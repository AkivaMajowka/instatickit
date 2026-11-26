import { MIN_PASSWORD_LENGTH } from "@instatickit/shared";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api";
import { useSubmit } from "../hooks";
import { Field, FormError } from "./ui";

/** Changing your own password; your other sessions are signed out. */
export function ChangePasswordForm({ onDone }: { onDone?: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [done, setDone] = useState(false);
  const mismatch = again.length > 0 && again !== next;
  const change = useSubmit(
    useCallback(async () => {
      await api.post("/auth/password", { currentPassword: current, newPassword: next });
      setCurrent("");
      setNext("");
      setAgain("");
      setDone(true);
      onDone?.();
    }, [current, next, onDone]),
  );
  return (
      <form
        className="stack-form"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          setDone(false);
          void change.submit();
        }}
        noValidate
      >
        <Field label="Current password" type="password" autoComplete="current-password" value={current} onChange={(event) => setCurrent(event.target.value)} error={change.fields.currentPassword} />
        <Field label="New password" type="password" autoComplete="new-password" value={next} onChange={(event) => setNext(event.target.value)} hint={`At least ${MIN_PASSWORD_LENGTH} characters. Your other sessions are signed out.`} error={change.fields.newPassword} />
        <Field label="New password again" type="password" autoComplete="new-password" value={again} onChange={(event) => setAgain(event.target.value)} error={mismatch ? "The passwords don't match" : undefined} />
        <FormError message={change.error} />
        {done && <p className="small" style={{ color: "var(--success-text)" }}>Password changed. Other devices were signed out.</p>}
        <div className="form-actions">
          <button type="submit" className="button-primary" disabled={change.pending || !current || next.length < MIN_PASSWORD_LENGTH || next !== again}>
            {change.pending ? "Saving…" : "Change password"}
          </button>
        </div>
      </form>
  );
}
