import { MIN_PASSWORD_LENGTH, type MeResponse } from "@instatickit/shared";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api";
import { Field, FormError } from "../components/ui";
import { useSubmit } from "../hooks";

/** Restores an InstaticKit export into this fresh install, in place of setup. */
function RestoreForm({ onCancel }: { onCancel: () => void }) {
  const [restored, setRestored] = useState<{ users: number; sites: number } | null>(null);
  const { submit, pending, error, fields } = useSubmit(
    useCallback(async (form: FormData) => {
      setRestored(await api.upload<{ users: number; sites: number }>("/setup/import", form));
    }, []),
  );
  if (restored) {
    return (
      <div className="auth-card auth-card-wide">
        <p className="eyebrow">Restored</p>
        <h1>InstaticKit is restored</h1>
        <p className="muted">
          {restored.users} account{restored.users === 1 ? "" : "s"} and {restored.sites} site{restored.sites === 1 ? "" : "s"} came across. Sign in
          with your existing email and password. If InstaticKit's address changed, run <code>instatickit-agent set-url --url &lt;new address&gt;</code> on
          each Docker host and restart its agent.
        </p>
        <button type="button" className="button-primary" onClick={() => window.location.reload()}>
          Sign in
        </button>
      </div>
    );
  }
  return (
    <form
      className="auth-card auth-card-wide"
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        void submit(new FormData(event.currentTarget));
      }}
      noValidate
    >
      <p className="eyebrow">First-time setup</p>
      <h1>Restore from an export</h1>
      <p className="muted">
        Bring an existing InstaticKit across: its accounts, sites, hosting accounts and history. The sites themselves keep running where they are.
      </p>
      <Field label="Setup code" name="setupToken" autoComplete="off" autoCapitalize="none" spellCheck={false} required error={fields.setupToken} />
      <div className="field">
        <label htmlFor="restore-file">Export file</label>
        <input id="restore-file" name="file" type="file" accept=".instatickit,.istudio,.studiohq" required />
        {fields.file && <p className="field-error">{fields.file}</p>}
      </div>
      <Field label="Passphrase" name="passphrase" type="password" autoComplete="off" required hint="The passphrase chosen when the export was made." error={fields.passphrase} />
      <FormError message={error} />
      <div className="form-actions">
        <button type="submit" className="button-primary" disabled={pending}>
          {pending ? "Restoring…" : "Restore"}
        </button>
        <button type="button" className="button-quiet" onClick={onCancel}>
          Set up a new workspace instead
        </button>
      </div>
    </form>
  );
}

export function Setup({ onComplete }: { onComplete: (me: MeResponse) => void }) {
  const [restoring, setRestoring] = useState(false);
  const { submit, pending, error, fields } = useSubmit(
    useCallback(
      async (form: FormData) => {
        const baseDomain = String(form.get("baseDomain") ?? "").trim();
        const me = await api.post<MeResponse>("/setup", {
          setupToken: form.get("setupToken"),
          name: form.get("name"),
          email: form.get("email"),
          password: form.get("password"),
          workspaceName: form.get("workspaceName"),
          baseDomain: baseDomain || null,
        });
        onComplete(me);
      },
      [onComplete],
    ),
  );

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit(new FormData(event.currentTarget));
  };

  if (restoring) {
    return (
      <div className="auth-layout">
        <RestoreForm onCancel={() => setRestoring(false)} />
      </div>
    );
  }

  return (
    <div className="auth-layout">
      <form className="auth-card auth-card-wide" onSubmit={onSubmit} noValidate>
        <p className="eyebrow">First-time setup</p>
        <h1>Set up InstaticKit</h1>
        <p className="muted">
          Create the owner account for this installation. This is separate from the admin login
          of each Instatic site.
        </p>

        <Field
          label="Setup code"
          name="setupToken"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          required
          hint={
            <>
              Printed in the InstaticKit logs when it starts, for example with{" "}
              <code>docker compose logs app</code>. It proves you operate this server.
            </>
          }
          error={fields.setupToken}
        />

        <fieldset>
          <legend>Owner account</legend>
          <Field label="Your name" name="name" autoComplete="name" required error={fields.name} />
          <Field label="Email" name="email" type="email" autoComplete="email" required error={fields.email} />
          <Field
            label="Password"
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={MIN_PASSWORD_LENGTH}
            required
            hint={`At least ${MIN_PASSWORD_LENGTH} characters.`}
            error={fields.password}
          />
        </fieldset>

        <fieldset>
          <legend>Workspace</legend>
          <Field
            label="Workspace name"
            name="workspaceName"
            placeholder="Northstar Studio"
            required
            error={fields.workspaceName}
          />
          <Field
            label="Base domain for sites (optional)"
            name="baseDomain"
            placeholder="sites.example.com"
            autoCapitalize="none"
            spellCheck={false}
            hint="Docker-hosted projects get subdomains such as project.sites.example.com. You can set this later."
            error={fields.baseDomain}
          />
        </fieldset>

        <FormError message={error} />
        <div className="form-actions">
          <button type="submit" className="button-primary" disabled={pending}>
            {pending ? "Creating workspace…" : "Create workspace"}
          </button>
          <button type="button" className="button-quiet" onClick={() => setRestoring(true)}>
            Restore from an export instead
          </button>
        </div>
      </form>
    </div>
  );
}
