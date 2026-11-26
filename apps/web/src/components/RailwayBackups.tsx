import {
  RAILWAY_BACKUP_SCHEDULES,
  can,
  type AcceptedOperationResponse,
  type InstanceDto,
  type ProjectDto,
  type RailwayBackupDto,
  type RailwayBackupScheduleKind,
  type RailwayBackupsResponse,
} from "@instatickit/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { formatBytes, timeAgo } from "../format";
import { useResource, useSubmit } from "../hooks";
import { useSession } from "../session";
import { Checkbox, ConfirmDialog, Field, FormError } from "./ui";

function when(iso: string) {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Railway's schedules and how long each keeps its backups (docs.railway.com/volumes/backups). */
const SCHEDULES: Record<RailwayBackupScheduleKind, { label: string; keeps: string }> = {
  DAILY: { label: "Daily", keeps: "kept 6 days" },
  WEEKLY: { label: "Weekly", keeps: "kept 27 days" },
  MONTHLY: { label: "Monthly", keeps: "kept 89 days" },
};

/**
 * Railway's own backups of a site's volume (feasibility doc §28). Railway takes
 * and stores them, in the user's Railway project; InstaticKit starts them,
 * sets the schedules and restores. A restore goes into a new volume, and the
 * old one is kept unmounted, so restoring loses nothing.
 */
export function RailwayBackups({ project, instance, onQueued }: { project: ProjectDto; instance: InstanceDto; onQueued: (operationId: string) => void }) {
  const { me } = useSession();
  const [list, reload] = useResource<RailwayBackupsResponse>(`/instances/${instance.id}/railway-backups`);
  const [restoring, setRestoring] = useState<RailwayBackupDto | null>(null);
  const [deleting, setDeleting] = useState<RailwayBackupDto | null>(null);
  const [confirmSlug, setConfirmSlug] = useState("");
  const busy = instance.activeOperationId !== null;
  const canChange = can(me.role, "projects:deploy");

  // A backup or restore finishing changes the list: read it again when the site goes idle.
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy) reload();
    wasBusy.current = busy;
  }, [busy, reload]);

  const create = useSubmit(
    useCallback(async () => {
      const { operationId } = await api.post<AcceptedOperationResponse>(`/instances/${instance.id}/railway-backups`, {});
      onQueued(operationId);
    }, [instance.id, onQueued]),
  );
  const schedule = useSubmit(
    useCallback(
      async (schedules: RailwayBackupScheduleKind[]) => {
        await api.post(`/instances/${instance.id}/railway-backups/schedules`, { schedules });
        reload();
      },
      [instance.id, reload],
    ),
  );
  const restore = useSubmit(
    useCallback(async () => {
      if (!restoring) return;
      const { operationId } = await api.post<AcceptedOperationResponse>(`/instances/${instance.id}/railway-backups/restore`, { backupId: restoring.id, confirmSlug });
      setRestoring(null);
      setConfirmSlug("");
      onQueued(operationId);
    }, [instance.id, restoring, confirmSlug, onQueued]),
  );
  const remove = useSubmit(
    useCallback(async () => {
      if (!deleting) return;
      await api.post(`/instances/${instance.id}/railway-backups/${encodeURIComponent(deleting.id)}/delete`);
      setDeleting(null);
      reload();
    }, [instance.id, deleting, reload]),
  );

  const data = list.state === "ready" ? list.data : null;
  const items = data?.items ?? [];
  const schedules = data?.schedules ?? [];
  const toggle = (kind: RailwayBackupScheduleKind, on: boolean) =>
    void schedule.submit(RAILWAY_BACKUP_SCHEDULES.filter((candidate) => (candidate === kind ? on : schedules.includes(candidate))));

  return (
    <>
      <section className="panel">
        <h2>Backups</h2>
        <p className="muted">
          Railway backs up this site's volume, which holds its database and uploads. The backups stay in your Railway project, and Railway bills
          for the space they use. The encryption key stays in InstaticKit.
        </p>
        {list.state === "loading" && <p className="muted">Loading backups…</p>}
        <FormError message={list.state === "error" ? list.error.message : null} />
        {data && !data.available && <p className="callout">{data.reason}</p>}

        {data?.available && (
          <>
            {canChange && (
              <div className="form-actions">
                <button type="button" className="button-primary" disabled={busy || create.pending} onClick={() => void create.submit()}>
                  Back up now
                </button>
                <span className="muted small">
                  {busy ? "Another operation is in progress." : `${items.length}${data.limit > 0 ? ` of ${data.limit}` : ""} backups`}
                </span>
                <button type="button" className="button-quiet push-right" onClick={reload}>
                  Refresh
                </button>
              </div>
            )}
            <FormError message={create.error} />

            {items.length === 0 ? (
              <p className="muted small">No backups yet. Back up now, or turn on a schedule below.</p>
            ) : (
              <ul className="backup-list">
                {items.map((backup) => (
                  <li key={backup.id} className="backup-item">
                    <div>
                      <strong title={when(backup.createdAt)}>{timeAgo(backup.createdAt)}</strong>
                      <span className="muted small">
                        {backup.scheduled ? "Scheduled" : "Manual"}
                        {backup.name && ` · ${backup.name}`}
                        {backup.usedMB !== null && ` · ${formatBytes(backup.usedMB * 1024 ** 2)}`}
                        {backup.expiresAt && ` · kept until ${new Date(backup.expiresAt).toLocaleDateString()}`}
                      </span>
                    </div>
                    <div className="backup-actions">
                      {can(me.role, "projects:delete") && (
                        <button type="button" className="button-quiet" disabled={busy} onClick={() => setRestoring(backup)}>
                          Restore…
                        </button>
                      )}
                      {canChange && (
                        <button type="button" className="button-quiet" disabled={busy} onClick={() => setDeleting(backup)}>
                          Delete
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>

      {data?.available && (
        <section className="panel">
          <h2>Automatic backups</h2>
          <p className="muted">Railway takes these on its own schedule, even when InstaticKit is offline.</p>
          <div className="stack-form schedule-checks">
            {RAILWAY_BACKUP_SCHEDULES.map((kind) => (
              <Checkbox
                key={kind}
                label={SCHEDULES[kind].label}
                hint={SCHEDULES[kind].keeps}
                checked={schedules.includes(kind)}
                disabled={!canChange || schedule.pending}
                onChange={(event) => toggle(kind, event.target.checked)}
              />
            ))}
          </div>
          <FormError message={schedule.error} />
        </section>
      )}

      <ConfirmDialog
        open={restoring !== null}
        title={`Restore ${project.name}?`}
        confirmLabel="Restore this backup"
        danger
        pending={restore.pending}
        confirmDisabled={confirmSlug !== project.slug}
        onConfirm={() => void restore.submit()}
        onClose={() => {
          setRestoring(null);
          setConfirmSlug("");
        }}
      >
        {restoring && (
          <p>
            The site goes back to Railway's backup from {when(restoring.createdAt)}. Railway restores it into a new volume and redeploys the site on
            it, so expect a short outage. The current volume is kept, unmounted, in the Railway project with everything changed since then;
            Railway bills for it until you delete it there.
          </p>
        )}
        <Field
          label={`Type ${project.slug} to confirm`}
          value={confirmSlug}
          onChange={(event) => setConfirmSlug(event.target.value)}
          autoCapitalize="none"
          spellCheck={false}
          error={restore.fields.confirmSlug}
        />
        <FormError message={restore.error} />
      </ConfirmDialog>

      <ConfirmDialog
        open={deleting !== null}
        title="Delete this backup?"
        confirmLabel="Delete backup"
        danger
        pending={remove.pending}
        onConfirm={() => void remove.submit()}
        onClose={() => setDeleting(null)}
      >
        {deleting && <p>Railway deletes its backup from {when(deleting.createdAt)}. It can't be restored afterwards.</p>}
        <FormError message={remove.error} />
      </ConfirmDialog>
    </>
  );
}
