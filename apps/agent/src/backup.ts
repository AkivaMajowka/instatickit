import type { CommandPayload, CommandResult } from "@instatickit/agent-protocol";
import type { DockerApi, DockerContainerDetails } from "./docker";
import { POSTGRES_DB, POSTGRES_IMAGE, POSTGRES_USER, databasePassword, ownedDatabase, startDatabaseIfStopped } from "./database";
import { assertOwnedBy, ownedContainer } from "./instance";
import { PolicyViolation, assertAllowedImage, instanceResourceNames, managedLabels } from "./policy";

/**
 * Backups for Docker sites, following Instatic's own procedure
 * (docs/deployment/backup-restore.md): a consistent database snapshot taken while
 * the site runs (`VACUUM INTO` for SQLite, `pg_dump` for Postgres), then an archive
 * of the uploads. Archives live in the site's own `instatickit-<id>-backups` volume.
 *
 * InstaticKit chooses nothing here but two validated identifiers. Paths, scripts
 * and container settings are fixed by the agent. Helpers run the site's own image
 * with no network and no capabilities; only the Postgres helpers (the agent's own
 * Postgres image) join the site's private network, to reach its database.
 */

/** The docker-vps-v1 layout: SQLite at /app/data/cms.db, uploads at /app/uploads. */
const DATA_DIR = "/app/data";
const DATABASE = `${DATA_DIR}/cms.db`;
const BACKUP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export class BackupError extends Error {
  constructor(
    readonly code: "BACKUP_SITE_STOPPED" | "BACKUP_FAILED" | "BACKUP_MISSING" | "BACKUP_CORRUPT" | "RESTORE_FAILED",
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "BackupError";
  }
}

function assertBackupId(backupId: string) {
  if (!BACKUP_ID.test(backupId)) throw new PolicyViolation("Backup IDs must be lowercase UUIDs");
}

const snapshotName = (backupId: string) => `.instatickit-snapshot-${backupId}.db`;

// The scripts read their parameters from the environment, never from interpolation,
// so even an identifier that slipped past validation could not change what runs.

const ARCHIVE_SCRIPT = `set -eu
out="/backups/$BACKUP_ID.tar.gz"
tmp="/backups/.$BACKUP_ID.partial"
rm -f "$tmp"
tar -czf "$tmp" -C /src/data ".instatickit-snapshot-$BACKUP_ID.db" -C /src uploads
mv "$tmp" "$out"
echo "size=$(stat -c %s "$out")"
echo "sha256=$(sha256sum "$out" | cut -d' ' -f1)"`;

// Everything that can fail (missing archive, bad digest, bad archive) is checked
// before the live database and uploads are touched.
const RESTORE_SCRIPT = `set -eu
archive="/backups/$BACKUP_ID.tar.gz"
[ -f "$archive" ] || { echo "The backup archive is missing from this server." >&2; exit 3; }
echo "$BACKUP_SHA256  $archive" | sha256sum -c - >/dev/null 2>&1 || { echo "The backup archive does not match its recorded checksum." >&2; exit 4; }
stage="/dst/data/.instatickit-restore-$BACKUP_ID"
rm -rf "$stage"
mkdir -p "$stage"
tar -xzf "$archive" -C "$stage" || { rm -rf "$stage"; echo "The backup archive could not be read." >&2; exit 4; }
snap="$stage/.instatickit-snapshot-$BACKUP_ID.db"
# Archives made before the rename to InstaticKit name the snapshot .shq-snapshot-<id>.db.
[ -f "$snap" ] || snap="$stage/.shq-snapshot-$BACKUP_ID.db"
[ -f "$snap" ] || { rm -rf "$stage"; echo "The backup archive has no database." >&2; exit 4; }
rm -f /dst/data/cms.db /dst/data/cms.db-wal /dst/data/cms.db-shm
mv "$snap" /dst/data/cms.db
find /dst/uploads -mindepth 1 -delete
if [ -d "$stage/uploads" ]; then cp -a "$stage/uploads/." /dst/uploads/; fi
rm -rf "$stage"
echo restored`;

// Postgres sites. The dump is plain SQL, so restoring it needs nothing but psql.

const DUMP_SCRIPT = `set -eu
stage="/backups/.instatickit-stage-$BACKUP_ID"
rm -rf "$stage"
mkdir -p "$stage"
pg_dump --no-owner --no-privileges -f "$stage/database.sql" || { rm -rf "$stage"; echo "pg_dump failed." >&2; exit 5; }
echo dumped`;

// The site's image has GNU tar, which can archive from two directories at once.
const ARCHIVE_DUMP_SCRIPT = `set -eu
stage="/backups/.instatickit-stage-$BACKUP_ID"
out="/backups/$BACKUP_ID.tar.gz"
tmp="/backups/.$BACKUP_ID.partial"
trap 'rm -rf "$stage" "$tmp"' EXIT
[ -f "$stage/database.sql" ] || { echo "The database dump is missing." >&2; exit 5; }
rm -f "$tmp"
tar -czf "$tmp" -C "$stage" database.sql -C /src uploads
mv "$tmp" "$out"
echo "size=$(stat -c %s "$out")"
echo "sha256=$(sha256sum "$out" | cut -d' ' -f1)"`;

// Restored into a new database first, which replaces the live one only once it has
// fully loaded: a failure at any point leaves the site's data as it was.
const RESTORE_DATABASE_SCRIPT = `set -eu -o pipefail
archive="/backups/$BACKUP_ID.tar.gz"
[ -f "$archive" ] || { echo "The backup archive is missing from this server." >&2; exit 3; }
echo "$BACKUP_SHA256  $archive" | sha256sum -c - >/dev/null 2>&1 || { echo "The backup archive does not match its recorded checksum." >&2; exit 4; }
tar -tzf "$archive" database.sql >/dev/null 2>&1 || { echo "The backup archive has no Postgres database." >&2; exit 4; }
admin() { psql -X -q -v ON_ERROR_STOP=1 -d postgres "$@"; }
admin -c 'DROP DATABASE IF EXISTS instatickit_restore WITH (FORCE)' -c 'CREATE DATABASE instatickit_restore'
if ! tar -xzOf "$archive" database.sql | psql -X -q -v ON_ERROR_STOP=1 -d instatickit_restore >/dev/null; then
  admin -c 'DROP DATABASE IF EXISTS instatickit_restore WITH (FORCE)' || true
  echo "The database could not be restored from the backup." >&2
  exit 5
fi
admin -c 'DROP DATABASE ${POSTGRES_DB} WITH (FORCE)' -c 'ALTER DATABASE instatickit_restore RENAME TO ${POSTGRES_DB}'
echo restored`;

const RESTORE_UPLOADS_SCRIPT = `set -eu
archive="/backups/$BACKUP_ID.tar.gz"
[ -f "$archive" ] || { echo "The backup archive is missing from this server." >&2; exit 3; }
find /dst/uploads -mindepth 1 -delete
tar -xzf "$archive" -C /dst --no-overwrite-dir uploads
echo restored`;

const REMOVE_SCRIPT = `set -eu
archive="/backups/$BACKUP_ID.tar.gz"
if [ -f "$archive" ]; then rm -f "$archive"; echo removed=yes; else echo removed=no; fi`;

type HelperMount = { volume: string; target: string; readOnly: boolean };

type HelperOptions = { script: string; env: Record<string, string>; mounts: HelperMount[]; asRoot: boolean; readAnything?: boolean };

/**
 * A short-lived container from the site's own image: no network, no
 * capabilities, read-only root filesystem, only this site's volumes.
 */
function runHelper(docker: DockerApi, instanceId: string, container: DockerContainerDetails, options: HelperOptions, signal?: AbortSignal) {
  return runHelperContainer(docker, instanceId, { ...options, image: assertAllowedImage(container.Config.Image), network: "none" }, signal);
}

/**
 * The same, from the agent's Postgres image, on the site's private network: it reaches
 * only the site's database, as the database's own user.
 */
function runPostgresHelper(docker: DockerApi, instanceId: string, database: DockerContainerDetails, options: HelperOptions, signal?: AbortSignal) {
  const names = instanceResourceNames(instanceId);
  return runHelperContainer(
    docker,
    instanceId,
    {
      ...options,
      image: POSTGRES_IMAGE,
      network: names.network,
      env: { ...options.env, PGHOST: names.database, PGUSER: POSTGRES_USER, PGDATABASE: POSTGRES_DB, PGPASSWORD: databasePassword(database) },
    },
    signal,
  );
}

async function runHelperContainer(
  docker: DockerApi,
  instanceId: string,
  options: HelperOptions & { image: string; network: string },
  signal?: AbortSignal,
) {
  const image = options.image;
  const cpus = Math.min(1, (await docker.info(signal)).NCPU ?? 1);
  return docker.runToCompletion(
    `${instanceResourceNames(instanceId).container.replace(/-app$/, "")}-helper`,
    {
      Image: image,
      Entrypoint: ["/bin/sh", "-c"],
      Cmd: [options.script],
      Env: Object.entries(options.env).map(([key, value]) => `${key}=${value}`),
      // Root only to write into the backups volume, which Docker creates root-owned. Every
      // capability is dropped; archiving adds back only the right to read any file.
      ...(options.asRoot ? { User: "0:0" } : {}),
      Labels: managedLabels(instanceId, "helper"),
      Healthcheck: { Test: ["NONE"] },
      HostConfig: {
        Mounts: options.mounts.map((mount) => ({ Type: "volume", Source: mount.volume, Target: mount.target, ReadOnly: mount.readOnly })),
        NetworkMode: options.network,
        CapDrop: ["ALL"],
        ...(options.readAnything ? { CapAdd: ["DAC_READ_SEARCH"] } : {}),
        SecurityOpt: ["no-new-privileges:true"],
        ReadonlyRootfs: true,
        Memory: 512 * 1024 * 1024,
        NanoCpus: Math.round(cpus * 1e9),
        PidsLimit: 256,
        LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "1" } },
      },
    },
    signal,
  );
}

async function siteVolumes(
  docker: DockerApi,
  instanceId: string,
  options: { createBackups: boolean; postgres?: boolean },
  signal?: AbortSignal,
) {
  const names = instanceResourceNames(instanceId);
  const volumes = { data: names.volume("data"), uploads: names.volume("uploads"), backups: names.volume("backups") };
  // A Postgres site has no data volume: its database has its own container and volume.
  for (const role of options.postgres ? (["uploads"] as const) : (["data", "uploads"] as const)) {
    const volume = await docker.inspectVolume(volumes[role], signal);
    if (!volume) throw new PolicyViolation(`Volume ${volumes[role]} does not exist on this host`);
    assertOwnedBy("volume", volumes[role], volume.Labels, instanceId);
  }
  const backups = await docker.inspectVolume(volumes.backups, signal);
  if (backups) assertOwnedBy("volume", volumes.backups, backups.Labels, instanceId);
  else if (options.createBackups) await docker.createVolume(volumes.backups, managedLabels(instanceId, "backups"), signal);
  else throw new BackupError("BACKUP_MISSING", "This site has no backups on this server.", false);
  return volumes;
}

async function requireContainer(docker: DockerApi, instanceId: string, signal?: AbortSignal) {
  const container = await ownedContainer(docker, instanceId, signal);
  if (!container) throw new PolicyViolation(`Instance ${instanceId} has no container on this host`);
  return container;
}

export async function backupInstance(
  docker: DockerApi,
  payload: CommandPayload<"backup_instance">,
  signal?: AbortSignal,
): Promise<CommandResult<"backup_instance">> {
  assertBackupId(payload.backupId);
  const name = instanceResourceNames(payload.instanceId).container;
  const container = await requireContainer(docker, payload.instanceId, signal);
  if (!container.State.Running) {
    throw new BackupError("BACKUP_SITE_STOPPED", "The site is stopped. Start it, then take the backup.", false);
  }
  const database = await ownedDatabase(docker, payload.instanceId, signal);
  if (database) return backupPostgresSite(docker, payload, container, database, signal);
  const volumes = await siteVolumes(docker, payload.instanceId, { createBackups: true }, signal);
  const snapshot = `${DATA_DIR}/${snapshotName(payload.backupId)}`;

  // 1. The database, consistently, while the site keeps serving. A retry starts clean.
  await docker.exec(name, ["rm", "-f", snapshot], signal);
  const vacuum = await docker.exec(
    name,
    [
      "bun",
      "-e",
      `import { Database } from "bun:sqlite"; const db = new Database("${DATABASE}", { readonly: true }); db.exec("VACUUM INTO '${snapshot}'"); db.close();`,
    ],
    signal,
  );
  if (vacuum.exitCode !== 0) {
    throw new BackupError("BACKUP_FAILED", `The database snapshot failed: ${vacuum.output.trim().slice(0, 500)}`, true);
  }

  try {
    // 2. Then the uploads, so every file the snapshot refers to is in the archive.
    const archived = await runHelper(
      docker,
      payload.instanceId,
      container,
      {
        script: ARCHIVE_SCRIPT,
        env: { BACKUP_ID: payload.backupId },
        mounts: [
          { volume: volumes.data, target: "/src/data", readOnly: true },
          { volume: volumes.uploads, target: "/src/uploads", readOnly: true },
          { volume: volumes.backups, target: "/backups", readOnly: false },
        ],
        asRoot: true,
        readAnything: true,
      },
      signal,
    );
    const size = /^size=(\d+)$/m.exec(archived.output)?.[1];
    const sha256 = /^sha256=([0-9a-f]{64})$/m.exec(archived.output)?.[1];
    if (archived.exitCode !== 0 || !size || !sha256) {
      throw new BackupError("BACKUP_FAILED", `Archiving the site failed: ${archived.output.trim().slice(0, 500)}`, true);
    }
    return { volume: volumes.backups, file: `${payload.backupId}.tar.gz`, sizeBytes: Number(size), sha256 };
  } finally {
    await docker.exec(name, ["rm", "-f", snapshot]).catch(() => {});
  }
}

async function backupPostgresSite(
  docker: DockerApi,
  payload: CommandPayload<"backup_instance">,
  container: DockerContainerDetails,
  database: DockerContainerDetails,
  signal?: AbortSignal,
): Promise<CommandResult<"backup_instance">> {
  if (!database.State.Running) {
    throw new BackupError("BACKUP_SITE_STOPPED", "The site's database is stopped. Start the site, then take the backup.", false);
  }
  const volumes = await siteVolumes(docker, payload.instanceId, { createBackups: true, postgres: true }, signal);
  const env = { BACKUP_ID: payload.backupId };

  // 1. The database, consistently (pg_dump reads one snapshot), while the site keeps serving.
  const dumped = await runPostgresHelper(
    docker,
    payload.instanceId,
    database,
    { script: DUMP_SCRIPT, env, mounts: [{ volume: volumes.backups, target: "/backups", readOnly: false }], asRoot: true },
    signal,
  );
  if (dumped.exitCode !== 0) throw new BackupError("BACKUP_FAILED", `The database dump failed: ${dumped.output.trim().slice(0, 500)}`, true);

  // 2. Then the uploads, so every file the dump refers to is in the archive.
  const archived = await runHelper(
    docker,
    payload.instanceId,
    container,
    {
      script: ARCHIVE_DUMP_SCRIPT,
      env,
      mounts: [
        { volume: volumes.uploads, target: "/src/uploads", readOnly: true },
        { volume: volumes.backups, target: "/backups", readOnly: false },
      ],
      asRoot: true,
      readAnything: true,
    },
    signal,
  );
  const size = /^size=(\d+)$/m.exec(archived.output)?.[1];
  const sha256 = /^sha256=([0-9a-f]{64})$/m.exec(archived.output)?.[1];
  if (archived.exitCode !== 0 || !size || !sha256) {
    throw new BackupError("BACKUP_FAILED", `Archiving the site failed: ${archived.output.trim().slice(0, 500)}`, true);
  }
  return { volume: volumes.backups, file: `${payload.backupId}.tar.gz`, sizeBytes: Number(size), sha256 };
}

function restoreError(result: { exitCode: number; output: string }) {
  const message = result.output.trim().slice(0, 500);
  if (result.exitCode === 3) return new BackupError("BACKUP_MISSING", message, false);
  if (result.exitCode === 4) return new BackupError("BACKUP_CORRUPT", message, false);
  return new BackupError("RESTORE_FAILED", `The restore failed: ${message}`, true);
}

async function restorePostgresSite(
  docker: DockerApi,
  payload: CommandPayload<"restore_instance">,
  container: DockerContainerDetails,
  signal?: AbortSignal,
): Promise<CommandResult<"restore_instance">> {
  const name = instanceResourceNames(payload.instanceId).container;
  const volumes = await siteVolumes(docker, payload.instanceId, { createBackups: false, postgres: true }, signal);
  const env = { BACKUP_ID: payload.backupId, BACKUP_SHA256: payload.sha256 };
  const backupsReadOnly = { volume: volumes.backups, target: "/backups", readOnly: true };

  // The site stopped, so nothing writes while its data is replaced; the database running.
  await docker.stopContainer(name, signal);
  try {
    await startDatabaseIfStopped(docker, payload.instanceId, {}, signal);
    const database = await ownedDatabase(docker, payload.instanceId, signal);
    if (!database) throw new PolicyViolation(`Instance ${payload.instanceId} has no database on this host`);
    // 1. The database: every check first, then a swap only once the copy has fully loaded.
    const restored = await runPostgresHelper(
      docker,
      payload.instanceId,
      database,
      { script: RESTORE_DATABASE_SCRIPT, env, mounts: [backupsReadOnly], asRoot: false },
      signal,
    );
    if (restored.exitCode !== 0) throw restoreError(restored);
    // 2. The uploads, as the image's own user, so restored files belong to the site.
    const uploads = await runHelper(
      docker,
      payload.instanceId,
      container,
      {
        script: RESTORE_UPLOADS_SCRIPT,
        env,
        mounts: [{ volume: volumes.uploads, target: "/dst/uploads", readOnly: false }, backupsReadOnly],
        asRoot: false,
      },
      signal,
    );
    if (uploads.exitCode !== 0) throw restoreError(uploads);
  } finally {
    await docker.startContainer(name);
  }
  return { running: (await ownedContainer(docker, payload.instanceId, signal))?.State.Running ?? false };
}

export async function restoreInstance(
  docker: DockerApi,
  payload: CommandPayload<"restore_instance">,
  signal?: AbortSignal,
): Promise<CommandResult<"restore_instance">> {
  assertBackupId(payload.backupId);
  if (!SHA256.test(payload.sha256)) throw new PolicyViolation("Invalid backup checksum");
  const name = instanceResourceNames(payload.instanceId).container;
  const container = await requireContainer(docker, payload.instanceId, signal);
  if (await ownedDatabase(docker, payload.instanceId, signal)) return restorePostgresSite(docker, payload, container, signal);
  const volumes = await siteVolumes(docker, payload.instanceId, { createBackups: false }, signal);

  // Stopped, so nothing writes to the database while it is replaced.
  await docker.stopContainer(name, signal);
  let restored: { exitCode: number; output: string };
  try {
    restored = await runHelper(
      docker,
      payload.instanceId,
      container,
      {
        script: RESTORE_SCRIPT,
        env: { BACKUP_ID: payload.backupId, BACKUP_SHA256: payload.sha256 },
        mounts: [
          { volume: volumes.data, target: "/dst/data", readOnly: false },
          { volume: volumes.uploads, target: "/dst/uploads", readOnly: false },
          { volume: volumes.backups, target: "/backups", readOnly: true },
        ],
        // The image's own user, so restored files belong to the site.
        asRoot: false,
      },
      signal,
    );
  } finally {
    // Back up either way: a failed check left the live data untouched.
    await docker.startContainer(name);
  }
  if (restored.exitCode !== 0) throw restoreError(restored);
  return { running: (await ownedContainer(docker, payload.instanceId, signal))?.State.Running ?? false };
}

export async function removeBackup(
  docker: DockerApi,
  payload: CommandPayload<"remove_backup">,
  signal?: AbortSignal,
): Promise<CommandResult<"remove_backup">> {
  assertBackupId(payload.backupId);
  const container = await requireContainer(docker, payload.instanceId, signal);
  const names = instanceResourceNames(payload.instanceId);
  const backups = await docker.inspectVolume(names.volume("backups"), signal);
  if (!backups) return { removed: false };
  assertOwnedBy("volume", names.volume("backups"), backups.Labels, payload.instanceId);
  const result = await runHelper(
    docker,
    payload.instanceId,
    container,
    {
      script: REMOVE_SCRIPT,
      env: { BACKUP_ID: payload.backupId },
      mounts: [{ volume: names.volume("backups"), target: "/backups", readOnly: false }],
      asRoot: true,
    },
    signal,
  );
  if (result.exitCode !== 0) throw new BackupError("BACKUP_FAILED", `Removing the backup failed: ${result.output.trim().slice(0, 500)}`, true);
  return { removed: /removed=yes/.test(result.output) };
}
