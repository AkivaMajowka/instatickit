import { MIN_PASSWORD_LENGTH } from "@instatickit/shared";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api";
import { Field, FormError } from "../components/ui";
import { useSubmit } from "../hooks";

/** Sets a new password from a one-time reset link (`/reset-password?token=…`). */
export function ResetPassword() {
  const token = new URLSearchParams(window.location.search).get("token") ?? "";
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [done, setDone] = useState(false);
  const mismatch = again.length > 0 && again !== password;
  const reset = useSubmit(
    useCallback(async () => {
      await api.post("/auth/reset-password", { token, password });
      setDone(true);
    }, [token, password]),
  );
  const toSignIn = () => window.location.assign("/");

  return (
    <div className="auth-layout">
      {done ? (
        <div className="auth-card">
          <p className="eyebrow">InstaticKit</p>
          <h1>Password set</h1>
          <p className="muted">Sign in with your new password. Any other sessions of yours were signed out.</p>
          <button type="button" className="button-primary" onClick={toSignIn}>
            Sign in
          </button>
        </div>
      ) : !token ? (
        <div className="auth-card">
          <p className="eyebrow">InstaticKit</p>
          <h1>This link is incomplete</h1>
          <p className="muted">Open the whole reset link you were given, or ask for a new one.</p>
          <button type="button" className="button-quiet" onClick={toSignIn}>
            Back to sign in
          </button>
        </div>
      ) : (
        <form
          className="auth-card"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void reset.submit();
          }}
          noValidate
        >
          <p className="eyebrow">InstaticKit</p>
          <h1>Choose a new password</h1>
          <Field label="New password" type="password" autoComplete="new-password" autoFocus value={password} onChange={(event) => setPassword(event.target.value)} hint={`At least ${MIN_PASSWORD_LENGTH} characters.`} error={reset.fields.password} />
          <Field label="New password again" type="password" autoComplete="new-password" value={again} onChange={(event) => setAgain(event.target.value)} error={mismatch ? "The passwords don't match" : undefined} />
          <FormError message={reset.error} />
          <button type="submit" className="button-primary" disabled={reset.pending || password.length < MIN_PASSWORD_LENGTH || password !== again}>
            {reset.pending ? "Saving…" : "Set password"}
          </button>
          <button type="button" className="button-ghost" onClick={toSignIn}>
            Back to sign in
          </button>
        </form>
      )}
    </div>
  );
}
