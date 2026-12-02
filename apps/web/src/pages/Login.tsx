import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api";
import { CopyField, Field, FormError } from "../components/ui";
import { useSubmit } from "../hooks";

const resetCommand = (email: string) =>
  `docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec app bun run apps/api/src/reset-password.ts ${email || "you@example.com"}`;

/** There is no email to send a reset by: a member asks an owner or admin; the owner uses the server. */
function ForgotPassword({ email, onBack }: { email: string; onBack: () => void }) {
  return (
    <div className="auth-card auth-card-wide">
      <p className="eyebrow">InstaticKit</p>
      <h1>Forgot your password?</h1>
      <p className="muted">InstaticKit doesn't send email, so a new password comes from a one-time reset link:</p>
      <ul className="steps-list muted">
        <li>
          <strong style={{ color: "var(--text)" }}>Member of a workspace:</strong> ask its owner or an admin. They make a link in Settings → Members.
        </li>
        <li>
          <strong style={{ color: "var(--text)" }}>Owner:</strong> run this on the server InstaticKit is installed on, from its directory. It prints a link that works
          once, for 30 minutes.
        </li>
      </ul>
      <CopyField label="On the server" value={resetCommand(email)} />
      <div className="form-actions">
        <button type="button" className="button-quiet" onClick={onBack}>
          Back to sign in
        </button>
      </div>
    </div>
  );
}

export function Login({ onSignedIn }: { onSignedIn: () => Promise<void> }) {
  const [forgot, setForgot] = useState(false);
  const [email, setEmail] = useState("");
  const imported = new URLSearchParams(window.location.search).get("imported") === "1";
  const { submit, pending, error, fields } = useSubmit(
    useCallback(
      async (form: FormData) => {
        await api.post("/auth/login", { email: form.get("email"), password: form.get("password") });
        if (imported) window.history.replaceState(null, "", "/");
        await onSignedIn();
      },
      [onSignedIn, imported],
    ),
  );

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit(new FormData(event.currentTarget));
  };

  return (
    <div className="auth-layout">
      {forgot ? (
        <ForgotPassword email={email} onBack={() => setForgot(false)} />
      ) : (
        <form className="auth-card" onSubmit={onSubmit} noValidate>
          <p className="eyebrow">InstaticKit</p>
          <h1>Sign in</h1>
          {imported && <p className="form-error" style={{ background: "var(--info-10)", color: "var(--info-text)" }}>The import is done. Sign in with an account from the imported InstaticKit.</p>}
          <Field label="Email" name="email" type="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} error={fields.email} />
          <Field label="Password" name="password" type="password" autoComplete="current-password" required error={fields.password} />
          <FormError message={error} />
          <button type="submit" className="button-primary" disabled={pending}>
            {pending ? "Signing in…" : "Sign in"}
          </button>
          <button type="button" className="button-ghost" onClick={() => setForgot(true)}>
            Forgot your password?
          </button>
        </form>
      )}
    </div>
  );
}
