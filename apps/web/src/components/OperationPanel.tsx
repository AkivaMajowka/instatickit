import { can, type OperationDto } from "@instatickit/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { duration, isSettled, operationLabel, timeAgo } from "../format";
import { usePolledResource, useSubmit } from "../hooks";
import { useSession } from "../session";
import { ConfirmDialog, FormError, StatusBadge } from "./ui";

const STEP_ICONS: Record<string, string> = {
  succeeded: "✓",
  failed: "✕",
  running: "●",
  queued: "○",
  cancelled: "–",
  needs_attention: "!",
};

/**
 * One operation: its step timeline, the reason it stopped, and its logs.
 * Polls while the operation is still running.
 */
export function OperationPanel({ operationId, onSettled }: { operationId: string; onSettled?: () => void }) {
  const { me } = useSession();
  const [resource, reload] = usePolledResource<OperationDto>(`/operations/${operationId}`, (operation) => !isSettled(operation.status));
  // Tell the page when this operation finishes (not on every render), so it can refresh the site's state.
  const status = resource.state === "ready" ? resource.data.status : null;
  const previous = useRef(status);
  useEffect(() => {
    if (status && previous.current && !isSettled(previous.current) && isSettled(status)) onSettled?.();
    previous.current = status;
  }, [status, onSettled]);
  const [confirmingUnknown, setConfirmingUnknown] = useState(false);

  const retry = useSubmit(
    useCallback(
      async (confirmStepNotApplied: boolean) => {
        await api.post(`/operations/${operationId}/retry`, { confirmStepNotApplied });
        setConfirmingUnknown(false);
        reload();
      },
      [operationId, reload],
    ),
  );
  const cancel = useSubmit(
    useCallback(async () => {
      await api.post(`/operations/${operationId}/cancel`);
      reload();
    }, [operationId, reload]),
  );

  if (resource.state === "loading") return <p className="muted">Loading operation…</p>;
  if (resource.state === "error") return <FormError message={resource.error.message} />;
  const operation = resource.data;
  const canAct = can(me.role, "projects:deploy");
  const unknownOutcome = operation.status === "needs_attention" && operation.errorCode === "STEP_OUTCOME_UNKNOWN";
  const retryable = operation.status === "failed" || (operation.status === "needs_attention" && !unknownOutcome);

  return (
    <section className="panel operation" aria-live="polite">
      <div className="operation-head">
        <div>
          <h2>{operationLabel(operation.type)}</h2>
          <p className="muted small">
            Started {timeAgo(operation.startedAt ?? operation.createdAt)}
            {operation.startedAt ? ` · ${duration(operation.startedAt, operation.finishedAt)}` : ""}
            {operation.attempt > 1 ? ` · attempt ${operation.attempt}` : ""}
          </p>
        </div>
        <StatusBadge status={operation.status} />
      </div>

      <ol className="timeline">
        {operation.steps.map((step) => (
          <li key={step.key} className={`step step-${step.status}`}>
            <span className="step-icon" aria-hidden="true">
              {STEP_ICONS[step.status] ?? "○"}
            </span>
            <div>
              <span className="step-label">{step.label}</span>
              <span className="visually-hidden"> ({step.status.replace(/_/g, " ")})</span>
              {step.attempt > 1 && <span className="muted small"> · attempt {step.attempt}</span>}
              {step.errorMessage && step.status !== "succeeded" && <p className="step-error">{step.errorMessage}</p>}
            </div>
          </li>
        ))}
      </ol>

      {/* Shown once: skip the summary when the failed step already says the same. */}
      {operation.errorMessage && !operation.steps.some((step) => step.errorMessage && operation.errorMessage?.includes(step.errorMessage)) && (
        <FormError message={operation.errorMessage} />
      )}

      {canAct && (
        <div className="form-actions">
          {retryable && (
            <button type="button" className="button-primary" disabled={retry.pending} onClick={() => void retry.submit(false)}>
              Retry
            </button>
          )}
          {unknownOutcome && (
            <button type="button" className="button-primary" onClick={() => setConfirmingUnknown(true)}>
              I've checked the host, retry
            </button>
          )}
          {!isSettled(operation.status) && (
            <button type="button" className="button-quiet" disabled={cancel.pending} onClick={() => void cancel.submit()}>
              Cancel
            </button>
          )}
        </div>
      )}
      <FormError message={retry.error ?? cancel.error} />

      {operation.logs.length > 0 && (
        <details className="logs">
          <summary>Logs ({operation.logs.length})</summary>
          <pre>
            {operation.logs.map((log) => (
              <span key={log.seq} className={`log-${log.stream}`}>
                {new Date(log.createdAt).toLocaleTimeString()} {log.line}
                {"\n"}
              </span>
            ))}
          </pre>
        </details>
      )}

      <ConfirmDialog
        open={confirmingUnknown}
        title="Retry an interrupted step?"
        confirmLabel="Retry the step"
        pending={retry.pending}
        onConfirm={() => void retry.submit(true)}
        onClose={() => setConfirmingUnknown(false)}
      >
        <p>
          InstaticKit could not tell whether the interrupted step finished. Retry only after checking the host: running the step
          again could, for example, create a duplicate resource if it had already completed.
        </p>
      </ConfirmDialog>
    </section>
  );
}
