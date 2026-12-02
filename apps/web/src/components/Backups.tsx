import { can, type AcceptedOperationResponse, type BackupDto, type CreateBackupResponse, type InstanceDto, type ListResponse, type ProjectDto } from "@instatickit/shared";
import { useCallback, useState } from "react";
import { api } from "../api";
import { formatBytes, timeAgo } from "../format";
import { usePolledResource, useSubmit } from "../hooks";
import { useSession } from "../session";
import { ConfirmDialog, Field, FormError, StatusBadge } from "./ui";

const TRIGGER_LABELS: Record<BackupDto["trigger"], string> = { manual: "Manual", pre_restore: "Before a restore" };

function when(iso: string) {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * Backups of one Docker SQLite site. Stored on the site's own server, and the
 * panel says so: it protects against mistakes and bad updates, not against
 * losing the server.
 */
export function Backups({
  project,
  instance,
  onQueued,
}: {
  project: ProjectDto;
  instance: InstanceDto;
  onQueued: (operationId: string) => void;
}) {
  const { me } = useSession();
  const [list, reload] = usePolledResource<ListResponse<BackupDto>>(`/instances/${instance.id}/backups`, (data) =>
    data.items.some((backup) => backup.status === "creating"),
  );
  const [restoring, setRestoring] = useState<BackupDto | null>(null);
  const [deleting, setDeleting] = useState<BackupDto | null>(null);
  const [confirmSlug, setConfirmSlug] = useState("");
  const busy = instance.activeOperationId !== null;

  const create = useSubmit(
    useCallback(async () => {
      const { operationId } = await api.post<CreateBackupResponse>(`/instances/${instance.id}/backups`);
      onQueued(operationId);
      reload();
    }, [instance.id, onQueued, reload]),
  );
  const restore = useSubmit(
    useCallback(async () => {
      if (!restoring) return;
      const { operationId } = await api.post<AcceptedOperationResponse>(`/backups/${restoring.id}/restore`, { confirmSlug });
      setRestoring(null);
      setConfirmSlug("");
      onQueued(operationId);
      reload();
    }, [restoring, confirmSlug, onQueued, reload]),
  );
  const remove = useSubmit(
    useCallback(async () => {
      if (!deleting) return;
      const { operationId } = await api.post<AcceptedOperationResponse>(`/backups/${deleting.id}/delete`);
      setDeleting(null);
      onQueued(operationId);
      reload();
    }, [deleting, onQueued, reload]),
  );

  const items = list.state === "ready" ? list.data.items : [];
  const lastGood = items.find((backup) => backup.status === "available");

  return (
    <section className="panel">
      <h2>Backups</h2>
      <p className="muted">
        {lastGood ? `Last backup ${timeAgo(lastGood.completedAt ?? lastGood.createdAt)}.` : "No backups yet."} Each backup holds the
        site's database and uploads. The encryption key stays in InstaticKit. Backups are kept on the site's server, so they protect
        against mistakes and bad updates, not against losing the server.
      </p>
      {can(me.role, "projects:deploy") && (
        <div className="form-actions">
          <button type="button" className="button-primary" disabled={busy || create.pending || !instance.imageDigest} onClick={() => void create.submit()}>
            Back up now
          </button>
          {busy && <span className="muted small">Another operation is in progress.</span>}
        </div>
      )}
      <FormError message={create.error ?? (list.state === "error" ? list.error.message : null)} />

      {items.length > 0 && (
        <ul className="backup-list">
          {items.map((backup) => (
            <li key={backup.id} className="backup-item">
              <div>
                <strong title={when(backup.createdAt)}>{timeAgo(backup.createdAt)}</strong>
                <span className="muted small">
                  {" · "}
                  {backup.sizeBytes !== null ? formatBytes(backup.sizeBytes) : "…"} · Instatic {backup.instaticVersion}
                  {backup.trigger !== "manual" && ` · ${TRIGGER_LABELS[backup.trigger]}`}
                </span>
                {backup.status === "failed" && backup.errorMessage && <p className="field-error small">{backup.errorMessage}</p>}
              </div>
              <div className="backup-actions">
                {backup.status !== "available" && <StatusBadge status={backup.status} />}
                {can(me.role, "projects:delete") && backup.restorable && (
                  <button type="button" className="button-quiet" disabled={busy} onClick={() => setRestoring(backup)}>
                    Restore…
                  </button>
                )}
                {can(me.role, "projects:delete") && backup.status !== "creating" && (
                  <button type="button" className="button-quiet" disabled={busy} onClick={() => setDeleting(backup)}>
                    Delete
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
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
            The site's database and uploads are replaced with the backup from {when(restoring.createdAt)}. Anything changed since then
            is lost, unless you restore the backup InstaticKit takes of the current state first. The site is offline for a moment.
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
        {deleting && <p>The backup from {when(deleting.createdAt)} is deleted from the site's server. This can't be undone.</p>}
        <FormError message={remove.error} />
      </ConfirmDialog>
    </section>
  );
}
