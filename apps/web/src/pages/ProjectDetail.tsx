import { can, type AcceptedOperationResponse, type InstanceDto, type InstanceLogsResponse, type ListResponse, type OperationSummaryDto, type ProjectDto } from "@instatickit/shared";
import { useCallback, useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { api } from "../api";
import { Backups } from "../components/Backups";
import { Domains } from "../components/Domains";
import { RailwayBackups } from "../components/RailwayBackups";
import { RenderSnapshots } from "../components/RenderSnapshots";
import { OperationPanel } from "../components/OperationPanel";
import { ExternalIcon } from "../components/icons";
import { Checkbox, ConfirmDialog, Facts, Field, FormError, PageHeader, ProviderChip, SelectField, StatusBadge } from "../components/ui";
import { isSettled, operationLabel, providerName, statusLabel, timeAgo } from "../format";
import { usePolledResource, useResource, useSubmit } from "../hooks";
import { isBehind, useReleases } from "../releases";
import { useSession } from "../session";

const TRANSITIONAL = new Set(["provisioning", "updating", "restoring", "deleting"]);


/** Railway and Render can't gate a site, so its setup is open to anyone with the address until the owner finishes it. */
function OpenSetupPanel({ instance, onReleased }: { instance: InstanceDto; onReleased: (operationId: string) => void }) {
  const release = useSubmit(
    useCallback(async () => {
      const { operationId } = await api.post<AcceptedOperationResponse>(`/instances/${instance.id}/setup-complete`);
      onReleased(operationId);
    }, [instance.id, onReleased]),
  );
  return (
    <section className="panel callout">
      <h2>Finish Instatic's setup now</h2>
      <p>
        {providerName(instance.providerId)} can't keep a new site private: whoever completes Instatic's setup first becomes its owner. Its
        address is hard to guess, but finish setup straight away.
      </p>
      <FormError message={release.error} />
      <div className="form-actions">
        {instance.adminUrl && (
          <a className="button button-primary" href={instance.adminUrl} target="_blank" rel="noopener noreferrer">
            Open setup page
          </a>
        )}
        <button type="button" className="button-quiet" disabled={release.pending} onClick={() => void release.submit()}>
          I've finished setup
        </button>
      </div>
    </section>
  );
}

/**
 * Resources changed or deleted outside InstaticKit (in Railway's dashboard, or by
 * hand on a Docker host). Says what is different and which action fits.
 */
function DriftPanel({ instance, onQueued, onChecked }: { instance: InstanceDto; onQueued: (operationId: string) => void; onChecked: () => void }) {
  const { me } = useSession();
  const canAct = can(me.role, "projects:deploy");
  const check = useSubmit(
    useCallback(async () => {
      await api.post(`/instances/${instance.id}/check`);
      onChecked();
    }, [instance.id, onChecked]),
  );
  const act = useSubmit(
    useCallback(
      async (path: string, body?: unknown) => {
        const { operationId } = await api.post<AcceptedOperationResponse>(path, body);
        onQueued(operationId);
      },
      [onQueued],
    ),
  );
  const { drift } = instance;
  const busy = instance.activeOperationId !== null;
  const lost = drift.problems.some((problem) => problem.dataLost);
  const gone = drift.problems.some((problem) => problem.problem === "missing" && /service|project/i.test(problem.resource));
  const runtimeOnly = !lost && !gone && drift.problems.every((problem) => problem.problem !== "missing" || /container|network/i.test(problem.message));
  const docker = instance.providerId === "docker";
  const where = docker ? "on its server" : `in ${providerName(instance.providerId)}`;
  const leftover = instance.providerId === "render" ? "the Render service" : "the Railway project";

  if (drift.state === "unreachable") {
    return (
      <section className="panel">
        <p className="muted small">
          {drift.detail} {drift.observedAt && `Last checked ${timeAgo(drift.observedAt)}.`}
        </p>
      </section>
    );
  }
  if (drift.state !== "drifted") return null;
  return (
    <section className="panel callout drift">
      <h2>Changed outside InstaticKit</h2>
      <p>{drift.detail}</p>
      <ul className="drift-list">
        {drift.problems.map((problem) => (
          <li key={`${problem.resource}:${problem.problem}`}>{problem.message}</li>
        ))}
      </ul>
      <p className="muted small">
        {lost
          ? `The data can't be recovered from ${where}. Delete the site to clean up what's left${docker ? "" : `, choosing to also delete its data to remove ${leftover}`}.`
          : gone
            ? `Delete the site to remove it from InstaticKit${docker ? "" : `, choosing to also delete its data to remove what's left ${where}`}.`
            : runtimeOnly && docker && drift.problems.some((problem) => problem.problem === "missing")
              ? "The site's data is intact. Recreate the container to bring it back."
              : "The site's data is intact. Restart it to bring it back."}
        {drift.observedAt && ` Checked ${timeAgo(drift.observedAt)}.`}
      </p>
      <FormError message={check.error ?? act.error} />
      <div className="form-actions">
        {canAct && !lost && !gone && docker && drift.problems.some((problem) => problem.problem === "missing") && (
          <button type="button" className="button-primary" disabled={busy || act.pending} onClick={() => void act.submit(`/instances/${instance.id}/deploy`, { instaticVersion: instance.instaticVersion })}>
            Recreate the container
          </button>
        )}
        {canAct && !lost && !gone && (!docker || drift.problems.every((problem) => problem.problem !== "missing")) && (
          <button type="button" className="button-primary" disabled={busy || act.pending} onClick={() => void act.submit(`/instances/${instance.id}/restart`)}>
            Restart
          </button>
        )}
        {canAct && (
          <button type="button" className="button-quiet" disabled={check.pending} onClick={() => void check.submit()}>
            {check.pending ? "Checking…" : "Check again"}
          </button>
        )}
      </div>
    </section>
  );
}

/** Recent logs from the hosting provider (Railway, Render). */
function LogsPanel({ instance }: { instance: InstanceDto }) {
  const [logs, reload] = useResource<InstanceLogsResponse>(`/instances/${instance.id}/logs`);
  return (
    <section className="panel">
      <div className="connection-head">
        <h2>Logs</h2>
        <button type="button" className="button-quiet" onClick={reload}>
          Refresh
        </button>
      </div>
      {logs.state === "loading" && <p className="muted">Loading logs…</p>}
      {logs.state === "error" && <FormError message={logs.error.message} />}
      {logs.state === "ready" &&
        (logs.data.lines.length === 0 ? (
          <p className="muted">No logs yet.</p>
        ) : (
          <pre className="log-lines mono">
            {logs.data.lines.map((line) => `${new Date(line.at).toLocaleTimeString()}  ${line.message}`).join("\n")}
          </pre>
        ))}
    </section>
  );
}

function SetupPanel({ instance, onReleased }: { instance: InstanceDto; onReleased: (operationId: string) => void }) {
  const open = useSubmit(
    useCallback(async () => {
      // Open the tab synchronously so popup blockers allow it, then point it at the link.
      const tab = window.open("about:blank", "_blank");
      try {
        const { url } = await api.get<{ url: string }>(`/instances/${instance.id}/claim-link`);
        if (tab) {
          tab.opener = null;
          tab.location.href = url;
        } else {
          window.location.href = url;
        }
      } catch (error) {
        tab?.close();
        throw error;
      }
    }, [instance.id]),
  );
  const release = useSubmit(
    useCallback(async () => {
      const { operationId } = await api.post<AcceptedOperationResponse>(`/instances/${instance.id}/setup-complete`);
      onReleased(operationId);
    }, [instance.id, onReleased]),
  );

  return (
    <section className="panel callout">
      <h2>Finish Instatic's setup</h2>
      <p>
        The site is running but private: visitors see a holding page. Open it from here to create its Instatic owner
        account, then open it to everyone.
      </p>
      <ol className="steps-list">
        <li>Open the setup page. It signs this browser in to the private site for 30 days.</li>
        <li>Create the Instatic owner account and site in the setup wizard there.</li>
        <li>Come back and open the site to visitors.</li>
      </ol>
      <FormError message={open.error ?? release.error} />
      <div className="form-actions">
        <button type="button" className="button-primary" disabled={open.pending} onClick={() => void open.submit()}>
          Open setup page
        </button>
        <button type="button" className="button-quiet" disabled={release.pending} onClick={() => void release.submit()}>
          I've finished setup, open the site
        </button>
      </div>
    </section>
  );
}

function Actions({ project, instance, onQueued }: { project: ProjectDto; instance: InstanceDto; onQueued: (operationId: string) => void }) {
  const { me } = useSession();
  const releases = useReleases();
  const navigate = useNavigate();
  const [version, setVersion] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [destroyData, setDestroyData] = useState(false);
  const [confirmSlug, setConfirmSlug] = useState("");
  // Brought-in sites: leave it running (default), stop it, or delete it; on Railway, how much to delete.
  const [adoptedMode, setAdoptedMode] = useState<"leave" | "stop" | "delete">("leave");
  const [deleteScope, setDeleteScope] = useState<"service" | "project">("service");
  const wipe = instance.adopted ? adoptedMode === "delete" : destroyData;
  const scope = instance.sharedProviderProject ? deleteScope : "project";
  const busy = instance.activeOperationId !== null;

  const act = useSubmit(
    useCallback(
      async (path: string, body?: unknown) => {
        const { operationId } = await api.post<AcceptedOperationResponse>(path, body);
        onQueued(operationId);
      },
      [onQueued],
    ),
  );
  const remove = useSubmit(
    useCallback(async () => {
      await api.post(`/projects/${project.id}/delete`, {
        destroyData: wipe,
        confirmSlug: wipe ? confirmSlug : undefined,
        ...(instance.adopted ? { stopSite: adoptedMode === "stop", deleteScope: scope } : {}),
      });
      setDeleting(false);
      navigate("/projects");
    }, [project.id, wipe, confirmSlug, instance.adopted, adoptedMode, scope, navigate]),
  );

  const onUpdate = (event: FormEvent) => {
    event.preventDefault();
    void act.submit(`/instances/${instance.id}/deploy`, { instaticVersion: version });
  };

  return (
    <>
      {/* Update, restart and stop act on a container, so they need a site that was deployed at least once. */}
      {can(me.role, "projects:deploy") && (instance.imageDigest || (instance.providerId !== "docker" && instance.publicUrl)) && (
        <section className="panel">
          <h2>Version and running state</h2>
          <form className="inline-form" onSubmit={onUpdate} noValidate>
            {releases && releases.items.length > 0 ? (
              <SelectField
                label="Instatic version"
                value={version || instance.instaticVersion}
                onChange={(event) => setVersion(event.target.value)}
                hint="Data and the site's encryption key are kept. Going back to an older version is a restore, so take a backup first."
                error={act.fields.instaticVersion}
              >
                {releases.items.slice(0, 12).map((release, index) => (
                  <option key={release.version} value={release.version}>
                    {release.version}
                    {index === 0 ? " (latest)" : ""}
                    {release.version === instance.instaticVersion ? " · current" : ""}
                  </option>
                ))}
              </SelectField>
            ) : (
              <Field
                label="Instatic version"
                value={version}
                onChange={(event) => setVersion(event.target.value)}
                placeholder={instance.instaticVersion}
                autoCapitalize="none"
                spellCheck={false}
                hint="Data and the site's encryption key are kept. Going back to an older version is a restore, so take a backup first."
                error={act.fields.instaticVersion}
              />
            )}
            <button type="submit" className="button-primary" disabled={busy || act.pending || !version || version === instance.instaticVersion}>
              Update
            </button>
          </form>
          <div className="form-actions">
            <button type="button" className="button-quiet" disabled={busy || act.pending} onClick={() => void act.submit(`/instances/${instance.id}/restart`)}>
              {instance.status === "stopped" ? "Start" : "Restart"}
            </button>
            {instance.status !== "stopped" && (
              <button type="button" className="button-quiet" disabled={busy || act.pending} onClick={() => void act.submit(`/instances/${instance.id}/stop`)}>
                Stop
              </button>
            )}
            {busy && <span className="muted small">Another operation is in progress.</span>}
          </div>
          <FormError message={act.error} />
        </section>
      )}

      {can(me.role, "projects:delete") && (
        <section className="panel danger-zone">
          <h2>{instance.adopted ? "Remove project" : "Delete project"}</h2>
          <p className="muted">
            {instance.adopted
              ? `Stops managing the site here. You choose whether it keeps running in ${providerName(instance.providerId)}, stops, or is deleted.`
              : "Removes the site from its host. By default its data and encryption key are kept so it can be restored."}
          </p>
          <div className="form-actions">
            <button type="button" className="button-danger-quiet" disabled={busy} onClick={() => setDeleting(true)}>
              {instance.adopted ? "Remove project…" : "Delete project…"}
            </button>
          </div>
        </section>
      )}

      <ConfirmDialog
        open={deleting}
        title={instance.adopted && adoptedMode === "leave" ? `Remove ${project.name} from InstaticKit?` : `Delete ${project.name}?`}
        confirmLabel={wipe ? "Delete site and data" : instance.adopted ? (adoptedMode === "stop" ? "Stop and remove" : "Remove from InstaticKit") : "Delete site, keep data"}
        danger
        pending={remove.pending}
        confirmDisabled={wipe && confirmSlug !== project.slug}
        onConfirm={() => void remove.submit()}
        onClose={() => setDeleting(false)}
      >
        {instance.adopted ? (
          <div className="stack-form" role="radiogroup" aria-label="What happens to the site">
            <p>InstaticKit stops managing it. What should happen to it in {providerName(instance.providerId)}?</p>
            <RadioChoice
              name="adopted-mode"
              checked={adoptedMode === "leave"}
              onChange={() => setAdoptedMode("leave")}
              label="Leave it running"
              hint={<>Nothing changes in {providerName(instance.providerId)}. It keeps answering at <span className="mono">{instance.hostname}</span>.</>}
            />
            <RadioChoice
              name="adopted-mode"
              checked={adoptedMode === "stop"}
              onChange={() => setAdoptedMode("stop")}
              label="Stop it, keep its data"
              hint={
                instance.providerId === "railway"
                  ? "Its deployment stops. The service and volume stay in Railway, which keeps billing for the volume."
                  : "The service is suspended. It and its disk stay in Render, which keeps billing for the disk."
              }
            />
            <RadioChoice
              name="adopted-mode"
              checked={adoptedMode === "delete"}
              onChange={() => setAdoptedMode("delete")}
              label="Delete it and its data permanently"
              hint={
                instance.providerId === "render"
                  ? "Deletes the Render service and its disk with the database and uploads, and the encryption key."
                  : instance.sharedProviderProject
                    ? "Choose how much below."
                    : "Deletes its Railway project (it holds only this site), the volume with the database and uploads, and the encryption key."
              }
            />
            {adoptedMode === "delete" && instance.providerId === "railway" && instance.sharedProviderProject && (
              <div className="radio-nested" role="radiogroup" aria-label="How much to delete">
                <RadioChoice name="delete-scope" checked={deleteScope === "service"} onChange={() => setDeleteScope("service")} label="Only this site's service and volume" hint="The other services in the Railway project are untouched." />
                <RadioChoice
                  name="delete-scope"
                  checked={deleteScope === "project"}
                  onChange={() => setDeleteScope("project")}
                  label="The whole Railway project"
                  hint="Everything in it, including its other services and their data."
                />
              </div>
            )}
          </div>
        ) : (
          <>
            {instance.providerId === "railway" ? (
              <p>
                The site stops and <span className="mono">{instance.hostname}</span> stops answering. Its Railway project and volume stay in your
                Railway account, where Railway keeps billing for them, unless you also delete the data.
              </p>
            ) : instance.providerId === "render" ? (
              <p>
                The site's Render service is suspended and <span className="mono">{instance.hostname}</span> stops answering. The service and its
                disk stay in your Render account, where Render keeps billing for the disk, unless you also delete the data.
              </p>
            ) : (
              <p>
                The container, route and private network are removed and <span className="mono">{instance.hostname}</span> stops
                answering.
              </p>
            )}
            <Checkbox
              label="Also delete the site's data permanently"
              checked={destroyData && instance.dataDeletionAllowed}
              disabled={!instance.dataDeletionAllowed}
              onChange={(event) => setDestroyData(event.target.checked)}
              hint={
                instance.dataDeletionAllowed
                  ? instance.providerId === "railway"
                    ? "Deletes the Railway project, its volume with the database and uploads, and the encryption key."
                    : instance.providerId === "render"
                      ? "Deletes the Render service, its disk with the database and uploads, and the encryption key."
                      : "Deletes the database, uploads and encryption key."
                  : "Not available: this site's server keeps site data. Its operator can allow deletion by setting ALLOW_DATA_DELETION=true for the agent."
              }
            />
          </>
        )}
        {wipe && (
          <Field
            label={`Type ${project.slug} to confirm`}
            value={confirmSlug}
            onChange={(event) => setConfirmSlug(event.target.value)}
            autoCapitalize="none"
            spellCheck={false}
            error={remove.fields.confirmSlug}
          />
        )}
        <FormError message={remove.error} />
      </ConfirmDialog>
    </>
  );
}

/** One option of a radio group, laid out like a checkbox with a hint. */
/** The name is Instatic's: there's nothing to edit here, so say where it changes. */
function ProjectName({ project }: { project: ProjectDto }) {
  return (
    <section className="panel">
      <h2>Name</h2>
      <Facts
        items={[
          ["Name", project.name],
          ["Slug", <span className="mono">{project.slug}</span>],
        ]}
      />
      <p className="muted">
        The name comes from Instatic. Rename the site there, and InstaticKit picks up the new name within five minutes. The slug, and the address
        made from it, stay the same.
      </p>
    </section>
  );
}

function RadioChoice({ name, checked, onChange, label, hint }: { name: string; checked: boolean; onChange: () => void; label: string; hint?: ReactNode }) {
  const id = useId();
  return (
    <div className="checkbox">
      <input id={id} type="radio" name={name} checked={checked} onChange={onChange} aria-describedby={hint ? `${id}-hint` : undefined} />
      <div>
        <label htmlFor={id}>{label}</label>
        {hint && (
          <p className="field-hint" id={`${id}-hint`}>
            {hint}
          </p>
        )}
      </div>
    </div>
  );
}

type Tab = "overview" | "domains" | "backups" | "logs" | "settings";

/** The site's state in one list: is it up, is setup done, is it backed up, does it match what InstaticKit expects. */
function StatusWidget({ instance, goTo }: { instance: InstanceDto; goTo: (tab: Tab) => void }) {
  // A site changed outside InstaticKit may no longer be running, whatever was last recorded.
  const changedOutside = instance.drift.state === "drifted" && instance.status === "running";
  const rows: { level: "ok" | "warn" | "danger" | "info" | "busy" | ""; label: string; value: ReactNode }[] = [
    {
      level: changedOutside ? "danger" : instance.status === "running" ? "ok" : instance.status === "failed" ? "danger" : TRANSITIONAL.has(instance.status) ? "busy" : instance.status === "stopped" ? "" : "warn",
      label: "Site",
      value: changedOutside ? "Changed outside InstaticKit" : statusLabel(instance.status),
    },
    {
      level: changedOutside ? "" : instance.health === "healthy" ? "ok" : instance.health === "unhealthy" ? "danger" : "",
      label: "Health",
      value: instance.health === "healthy" ? `${changedOutside ? "Last healthy" : "Healthy ·"} ${timeAgo(instance.lastHealthyAt)}` : statusLabel(instance.health),
    },
    {
      level: instance.setupState !== "gated" ? "ok" : instance.providerId === "docker" ? "warn" : "danger",
      label: "Instatic setup",
      value: instance.setupState !== "gated" ? "Finished" : instance.providerId === "docker" ? "Private until finished" : "Open to anyone until finished",
    },
    {
      level:
        instance.providerId === "docker"
          ? instance.lastBackupAt && Date.now() - Date.parse(instance.lastBackupAt) < 7 * 864e5
            ? "ok"
            : "warn"
          : instance.providerId === "render"
            ? "ok"
            : "",
      label: "Backups",
      value:
        instance.providerId === "docker" ? (
          <button type="button" className="button-ghost button-sm" onClick={() => goTo("backups")}>
            {instance.lastBackupAt ? `Last ${timeAgo(instance.lastBackupAt)}` : "Never backed up"}
          </button>
        ) : instance.providerId === "render" ? (
          "Render snapshots daily"
        ) : (
          <button type="button" className="button-ghost button-sm" onClick={() => goTo("backups")}>
            Railway backups
          </button>
        ),
    },
    {
      level: instance.drift.state === "drifted" ? "danger" : instance.drift.state === "in_sync" ? "ok" : "",
      label: "Matches InstaticKit",
      value: instance.drift.state === "drifted" ? "Changed outside" : instance.drift.state === "in_sync" ? `Yes · checked ${timeAgo(instance.drift.observedAt)}` : instance.drift.state === "unreachable" ? "Couldn't check" : "Not checked yet",
    },
    ...(instance.domainsNeedingAttention > 0
      ? [
          {
            level: "warn" as const,
            label: "Domains",
            value: (
              <button type="button" className="button-ghost button-sm" onClick={() => goTo("domains")}>
                {instance.domainsNeedingAttention} not live
              </button>
            ),
          },
        ]
      : []),
  ];
  return (
    <section className="widget tint-mint span-7">
      <div className="widget-head">
        <h2 className="widget-title">Status</h2>
      </div>
      <ul className="status-list">
        {rows.map((row) => (
          <li key={row.label}>
            <span className={`sdot ${row.level ? `sdot-${row.level}` : ""}`} />
            <span>{row.label}</span>
            <span>{row.value}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The Instatic version, and a one-click update when a newer release exists. */
function VersionWidget({ instance, onQueued }: { instance: InstanceDto; onQueued: (operationId: string) => void }) {
  const { me } = useSession();
  const releases = useReleases();
  const [confirming, setConfirming] = useState(false);
  const latest = releases?.latest ?? null;
  const behind = isBehind(instance.instaticVersion, latest);
  const release = releases?.items.find((item) => item.version === latest);
  const canUpdate = can(me.role, "projects:deploy") && (instance.imageDigest || (instance.providerId !== "docker" && instance.publicUrl));
  const update = useSubmit(
    useCallback(async () => {
      const { operationId } = await api.post<AcceptedOperationResponse>(`/instances/${instance.id}/deploy`, { instaticVersion: latest });
      setConfirming(false);
      onQueued(operationId);
    }, [instance.id, latest, onQueued]),
  );
  return (
    <section className="widget tint-blue span-5">
      <div className="widget-head">
        <h2 className="widget-title">Instatic</h2>
        {release && (
          <a href={release.url} target="_blank" rel="noopener noreferrer" className="button button-ghost button-sm">
            Release notes
          </a>
        )}
      </div>
      <div className="version-row">
        <span className="kpi">{instance.instaticVersion}</span>
        {behind ? <span className="badge badge-update">{latest} available</span> : latest ? <span className="badge badge-active">Latest</span> : null}
      </div>
      <span className="kpi-sub">{behind && release ? `${latest} was released ${timeAgo(release.publishedAt)}` : releases?.error ?? "Data and encryption key are kept across updates"}</span>
      {behind && canUpdate && (
        <div className="form-actions">
          <button type="button" className="button-primary" disabled={instance.activeOperationId !== null} onClick={() => setConfirming(true)}>
            Update to {latest}
          </button>
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        title={`Update to Instatic ${latest}?`}
        confirmLabel="Update"
        pending={update.pending}
        onConfirm={() => void update.submit()}
        onClose={() => setConfirming(false)}
      >
        <p>
          The site's data and encryption key are kept. {instance.providerId === "docker" ? "It restarts on the new version within seconds." : "The new version is deployed; expect a short outage."}{" "}
          {instance.providerId === "docker" && (instance.lastBackupAt ? `Its last backup is from ${timeAgo(instance.lastBackupAt)}.` : "It has no backup yet; going back means restoring one, so consider backing up first.")}
        </p>
        <FormError message={update.error} />
      </ConfirmDialog>
    </section>
  );
}

/** A short form of the image digest the site runs, for the facts list. */
function shortDigest(digest: string | null) {
  if (!digest) return "not pulled yet";
  const hash = digest.includes("@") ? digest.split("@")[1]! : digest;
  return `${hash.slice(0, 19)}…`;
}

export function ProjectDetail() {
  const { projectId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const [selected, setSelected] = useState<string | null>(null);
  const [project, reloadProject] = usePolledResource<ProjectDto>(
    `/projects/${projectId}`,
    (data) => Boolean(data.instance?.activeOperationId) || TRANSITIONAL.has(data.instance?.status ?? ""),
  );
  const [history, reloadHistory] = usePolledResource<ListResponse<OperationSummaryDto>>(
    `/operations?projectId=${projectId}&limit=15`,
    (data) => data.items.some((operation) => !isSettled(operation.status)),
  );

  const refresh = useCallback(() => {
    reloadProject();
    reloadHistory();
  }, [reloadProject, reloadHistory]);
  const onQueued = useCallback(
    (operationId: string) => {
      setSelected(operationId);
      refresh();
    },
    [refresh],
  );

  const latest = history.state === "ready" ? history.data.items[0]?.id : undefined;
  const shown = selected ?? latest ?? null;
  useEffect(() => setSelected(null), [projectId]);

  if (project.state === "loading") return <p className="muted">Loading project…</p>;
  if (project.state === "error") {
    return (
      <>
        <FormError message={project.error.status === 404 ? "This project does not exist or was deleted." : project.error.message} />
        <p>
          <Link to="/projects">Back to projects</Link>
        </p>
      </>
    );
  }
  const data = project.data;
  const instance = data.instance;
  const live = instance && (instance.status === "running" || (instance.status === "awaiting_setup" && instance.setupState !== "gated"));
  const present = instance && instance.status !== "deleting";
  const hasDomains = present && ((instance.providerId === "docker" && instance.imageDigest) || (instance.providerId !== "docker" && instance.publicUrl));
  const hasLogs = (instance?.providerId === "railway" || instance?.providerId === "render") && Boolean(instance.publicUrl);
  const hasBackups = present && (instance.providerId !== "docker" || instance.imageDigest);
  const tabs: [Tab, string][] = [
    ["overview", "Overview"],
    ...(hasDomains ? [["domains", "Domains"] as [Tab, string]] : []),
    ...(hasBackups ? [["backups", "Backups"] as [Tab, string]] : []),
    ...(hasLogs ? [["logs", "Logs"] as [Tab, string]] : []),
    ["settings", "Settings"],
  ];
  const requested = params.get("tab") as Tab | null;
  const tab: Tab = tabs.some(([id]) => id === requested) ? requested! : "overview";
  const chooseTab = (next: Tab) => setParams(next === "overview" ? {} : { tab: next }, { replace: true });
  const running = history.state === "ready" ? history.data.items.find((operation) => !isSettled(operation.status)) : undefined;

  return (
    <>
      <PageHeader
        title={data.name}
        crumbs={
          <>
            <Link to="/projects">Projects</Link>
            <span aria-hidden="true">›</span>
            <span>{data.slug}</span>
          </>
        }
        badge={instance && <StatusBadge status={instance.drift.state === "drifted" ? "drifted" : instance.status} />}
        sub={
          instance && (
            <p className="project-sub">
              <ProviderChip providerId={instance.providerId} label={providerName(instance.providerId)} />
              <span>Instatic {instance.instaticVersion}</span>
              {instance.publicUrl && (
                <a href={instance.publicUrl} target="_blank" rel="noopener noreferrer">
                  {new URL(instance.publicUrl).host}
                </a>
              )}
            </p>
          )
        }
        actions={
          instance &&
          live && (
            <>
              {instance.publicUrl && (
                <a className="button button-quiet" href={instance.publicUrl} target="_blank" rel="noopener noreferrer">
                  Visit site
                  <ExternalIcon />
                </a>
              )}
              {instance.adminUrl && (
                <a className="button button-primary" href={instance.adminUrl} target="_blank" rel="noopener noreferrer">
                  Open admin
                </a>
              )}
            </>
          )
        }
      />

      {instance && <DriftPanel instance={instance} onQueued={onQueued} onChecked={refresh} />}

      {instance && instance.setupState === "gated" && instance.status === "awaiting_setup" && (
        instance.providerId === "docker" ? <SetupPanel instance={instance} onReleased={onQueued} /> : <OpenSetupPanel instance={instance} onReleased={onQueued} />
      )}

      <div className="tabs" role="tablist" aria-label="Project sections">
        {tabs.map(([id, label]) => (
          <button key={id} type="button" role="tab" id={`tab-${id}`} aria-selected={tab === id} aria-controls="tab-panel" onClick={() => chooseTab(id)}>
            {label}
            {id === "domains" && instance && instance.domainsNeedingAttention > 0 && <span className="tab-count">{instance.domainsNeedingAttention}</span>}
          </button>
        ))}
      </div>

      {running && tab !== "overview" && (
        <div className="activity-strip" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>
            <strong>{operationLabel(running.type)}</strong> is in progress.
          </span>
          <button type="button" className="button-ghost button-sm" onClick={() => chooseTab("overview")}>
            View progress
          </button>
        </div>
      )}

      <div id="tab-panel" className="tab-panel" key={tab} role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === "overview" && instance && (
          <div className="tiles">
            <StatusWidget instance={instance} goTo={chooseTab} />
            <VersionWidget instance={instance} onQueued={onQueued} />
          </div>
        )}
        {tab === "overview" && (
          <div className="detail-grid">
            <div className="detail-main">
              {shown ? (
                <OperationPanel key={shown} operationId={shown} onSettled={refresh} />
              ) : (
                <section className="panel">
                  <p className="muted">Nothing has run on this site yet.</p>
                </section>
              )}
              {history.state === "ready" && history.data.items.length > 1 && (
                <section className="panel tint-peach">
                  <h2>History</h2>
                  <ul className="history">
                    {history.data.items.map((operation) => (
                      <li key={operation.id}>
                        <button type="button" className={`history-item${operation.id === shown ? " selected" : ""}`} onClick={() => setSelected(operation.id)}>
                          <span className="truncate">{operationLabel(operation.type)}</span>
                          <StatusBadge status={operation.status} />
                          <span className="muted small">{timeAgo(operation.createdAt)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
            <div className="detail-side">
              {instance && (
                <section className="panel tint-violet">
                  <h2>Details</h2>
                  <Facts
                    items={[
                      ["Address", <span className="mono">{instance.hostname}</span>],
                      ["Runs on", <ProviderChip providerId={instance.providerId} label={instance.providerId === "docker" ? "Docker host" : providerName(instance.providerId)} />],
                      instance.providerId === "docker"
                        ? ["Image", <span className="mono" title={instance.imageDigest ?? undefined}>{shortDigest(instance.imageDigest)}</span>]
                        : ["Image", <span className="mono">instatic:{instance.instaticVersion}</span>],
                      ["Database", instance.databaseType === "postgres"
                        ? instance.providerId === "docker"
                          ? "Postgres, in its own container next to the site"
                          : "Postgres, a separate Railway service"
                        : "SQLite on a persistent volume"],
                      ["Created", timeAgo(instance.createdAt)],
                    ]}
                  />
                </section>
              )}
            </div>
          </div>
        )}
        {tab === "domains" && instance && (
          <div className="tab-body">
            <Domains instance={instance} onQueued={onQueued} />
          </div>
        )}
        {tab === "backups" && instance && (
          <div className="tab-body">
            {instance.providerId === "docker" && <Backups project={data} instance={instance} onQueued={onQueued} />}
            {instance.providerId === "render" && <RenderSnapshots project={data} instance={instance} onQueued={onQueued} />}
            {instance.providerId === "railway" && <RailwayBackups project={data} instance={instance} onQueued={onQueued} />}
          </div>
        )}
        {tab === "logs" && instance && (
          <div className="tab-body">
            <LogsPanel instance={instance} />
          </div>
        )}
        {tab === "settings" && (
          <div className="tab-body">
            <ProjectName project={data} />
            {/* "deleting" with nothing in flight means a delete failed: keep the actions so it can be tried again. */}
            {instance && !(instance.status === "deleting" && instance.activeOperationId) ? (
              <Actions project={data} instance={instance} onQueued={onQueued} />
            ) : (
              <section className="panel">
                <p className="muted">The site is being deleted.</p>
              </section>
            )}
          </div>
        )}
      </div>
    </>
  );
}
