import { can, type AcceptedOperationResponse, type InstanceDto, type ProjectDto, type ProviderSnapshotDto, type ProviderSnapshotsResponse } from "@instatickit/shared";
import { useCallback, useState } from "react";
import { api } from "../api";
import { timeAgo } from "../format";
import { useResource, useSubmit } from "../hooks";
import { useSession } from "../session";
import { ConfirmDialog, Field, FormError } from "./ui";

function when(iso: string) {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * Render's own daily snapshots of a site's disk (feasibility doc §25). Render
 * takes them and keeps them 7 days; InstaticKit lists and restores them, but
 * can't take one on demand, so a restore has no safety copy.
 */
export function RenderSnapshots({ project, instance, onQueued }: { project: ProjectDto; instance: InstanceDto; onQueued: (operationId: string) => void }) {
  const { me } = useSession();
  const [list, reload] = useResource<ProviderSnapshotsResponse>(`/instances/${instance.id}/snapshots`);
  const [restoring, setRestoring] = useState<ProviderSnapshotDto | null>(null);
  const [confirmSlug, setConfirmSlug] = useState("");
  const busy = instance.activeOperationId !== null;

  const restore = useSubmit(
    useCallback(async () => {
      if (!restoring) return;
      const { operationId } = await api.post<AcceptedOperationResponse>(`/instances/${instance.id}/snapshots/restore`, { snapshotCreatedAt: restoring.createdAt, confirmSlug });
      setRestoring(null);
      setConfirmSlug("");
      onQueued(operationId);
    }, [instance.id, restoring, confirmSlug, onQueued]),
  );

  const items = list.state === "ready" ? list.data.items : [];
  const close = () => {
    setRestoring(null);
    setConfirmSlug("");
  };

  return (
    <section className="panel">
      <div className="connection-head">
        <h2>Backups</h2>
        <button type="button" className="button-quiet" onClick={reload}>
          Refresh
        </button>
      </div>
      <p className="muted">
        Render snapshots this site's disk (its database and uploads) once a day and keeps each snapshot for 7 days. The encryption key
        stays in InstaticKit. InstaticKit can restore these snapshots, but it can't take one on demand.
      </p>
      {list.state === "loading" && <p className="muted">Loading snapshots…</p>}
      <FormError message={list.state === "error" ? list.error.message : null} />
      {list.state === "ready" && list.data.reason && <p className="muted small">{list.data.reason}</p>}

      {items.length > 0 && (
        <ul className="backup-list">
          {items.map((snapshot) => (
            <li key={snapshot.key} className="backup-item">
              <div>
                <strong title={when(snapshot.createdAt)}>{timeAgo(snapshot.createdAt)}</strong>
                <span className="muted small"> · Render snapshot · {when(snapshot.createdAt)}</span>
              </div>
              <div className="backup-actions">
                {can(me.role, "projects:delete") && (
                  <button type="button" className="button-quiet" disabled={busy} onClick={() => setRestoring(snapshot)}>
                    Restore…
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
        confirmLabel="Restore this snapshot"
        danger
        pending={restore.pending}
        confirmDisabled={confirmSlug !== project.slug}
        onConfirm={() => void restore.submit()}
        onClose={close}
      >
        {restoring && (
          <p>
            The site's disk is put back to Render's snapshot from {when(restoring.createdAt)}. Everything changed since then is lost, and
            no copy of the current state is kept: Render can't take one on demand. The site restarts on the restored disk.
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
    </section>
  );
}
