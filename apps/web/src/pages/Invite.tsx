import { MIN_PASSWORD_LENGTH, type InvitationPreviewResponse, type MeResponse } from "@instatickit/shared";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, api } from "../api";
import { Field, FormError } from "../components/ui";
import { useSubmit } from "../hooks";

const ROLE_TEXT: Record<InvitationPreviewResponse["role"], string> = { admin: "an admin", developer: "a developer", viewer: "a viewer" };

/** Joins the workspace from a one-time invitation link (`/invite?token=…`): name and password, then signed in. */
export function Invite({ onJoined }: { onJoined: (me: MeResponse) => void }) {
  const token = new URLSearchParams(window.location.search).get("token") ?? "";
  const [preview, setPreview] = useState<InvitationPreviewResponse | null>(null);
  const [problem, setProblem] = useState<string | null>(token ? null : "This invitation link is incomplete. Open the whole link you were sent.");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const mismatch = again.length > 0 && again !== password;

  useEffect(() => {
    if (!token) return;
    api
      .post<InvitationPreviewResponse>("/auth/invitation", { token })
      .then(setPreview)
      .catch((error: unknown) => setProblem(error instanceof ApiError ? error.message : "Couldn't open this invitation."));
  }, [token]);

  const join = useSubmit(
    useCallback(async () => {
      const me = await api.post<MeResponse>("/auth/accept-invitation", { token, name, password });
      window.history.replaceState(null, "", "/");
      onJoined(me);
    }, [token, name, password, onJoined]),
  );

  return (
    <div className="auth-layout">
      {problem ? (
        <div className="auth-card">
          <p className="eyebrow">InstaticKit</p>
          <h1>This invitation can't be used</h1>
          <p className="muted">{problem}</p>
          <button type="button" className="button-quiet" onClick={() => window.location.assign("/")}>
            Go to sign in
          </button>
        </div>
      ) : !preview ? (
        <div className="auth-card">
          <p className="muted">Opening the invitation…</p>
        </div>
      ) : (
        <form
          className="auth-card"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void join.submit();
          }}
          noValidate
        >
          <p className="eyebrow">InstaticKit</p>
          <h1>Join {preview.workspaceName}</h1>
          <p className="muted">
            {preview.invitedBy ? `${preview.invitedBy} invited you` : "You're invited"} as {ROLE_TEXT[preview.role]}. You'll sign in as{" "}
            <span className="mono">{preview.email}</span>.
          </p>
          <Field label="Your name" autoComplete="name" autoFocus value={name} onChange={(event) => setName(event.target.value)} error={join.fields.name} />
          <Field label="Password" type="password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} hint={`At least ${MIN_PASSWORD_LENGTH} characters.`} error={join.fields.password} />
          <Field label="Password again" type="password" autoComplete="new-password" value={again} onChange={(event) => setAgain(event.target.value)} error={mismatch ? "The passwords don't match" : undefined} />
          <FormError message={join.error} />
          <button type="submit" className="button-primary" disabled={join.pending || !name.trim() || password.length < MIN_PASSWORD_LENGTH || password !== again}>
            {join.pending ? "Joining…" : "Join workspace"}
          </button>
        </form>
      )}
    </div>
  );
}
