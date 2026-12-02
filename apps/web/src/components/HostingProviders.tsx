import { can, type ListResponse, type ProviderConnectionDto, type RenderWorkspaceDto } from "@instatickit/shared";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api";
import { formatBytes, timeAgo } from "../format";
import { useResource, useSubmit } from "../hooks";
import { useSession } from "../session";
import { ConfirmDialog, Facts, Field, FormError, ProviderChip, SelectField, StatusBadge } from "./ui";

const TOKEN_HELP = "In Railway, open Workspace settings → Tokens and create a workspace token.";
const RENDER_KEY_HELP = "In Render, open Account settings → API keys and create a key.";

/** What an account can do for a site, as short pills; plan-dependent on Railway, fixed on Render. */
function capabilities(connection: ProviderConnectionDto): { text: string; on: boolean }[] {
  if (connection.providerId === "render") {
    return [
      { text: "Daily snapshots", on: true },
      { text: "Custom domains", on: true },
    ];
  }
  const limits = connection.limits;
  return [
    { text: "Backups", on: Boolean(limits?.backups) },
    { text: "Custom domains", on: Boolean(limits?.customDomains) },
    ...(connection.sitesSleepWhenIdle ? [{ text: "Sleeps when idle", on: false }] : []),
  ];
}

export function ConnectionCard({ connection, onChanged }: { connection: ProviderConnectionDto; onChanged: () => void }) {
  const { me } = useSession();
  const canManage = can(me.role, "hosts:manage");
  const [replacing, setReplacing] = useState(false);
  const [token, setToken] = useState("");
  const [disconnecting, setDisconnecting] = useState(false);
  const check = useSubmit(
    useCallback(async () => {
      await api.post(`/provider-connections/${connection.id}/check`);
      onChanged();
    }, [connection.id, onChanged]),
  );
  const replace = useSubmit(
    useCallback(async () => {
      await api.post(`/provider-connections/${connection.id}/token`, { token });
      setToken("");
      setReplacing(false);
      onChanged();
    }, [connection.id, token, onChanged]),
  );
  const disconnect = useSubmit(
    useCallback(async () => {
      await api.post(`/provider-connections/${connection.id}/disconnect`);
      setDisconnecting(false);
      onChanged();
    }, [connection.id, onChanged]),
  );
  const limits = connection.limits;

  return (
    <li className="panel place-card">
      <div className="panel-head" style={{ alignItems: "flex-start" }}>
        <div className="place-card-title">
          <strong className="truncate">{connection.displayName.replace(/^(Railway|Render) · /, "")}</strong>
          <span className="place-card-sub">
            <ProviderChip providerId={connection.providerId} />
          </span>
        </div>
        <StatusBadge status={connection.status === "valid" ? "connected" : connection.status} />
      </div>
      <Facts
        items={[
          ["Sites", limits ? `${connection.sites}${limits.projects > 0 ? ` of ${limits.projects}` : ""}` : String(connection.sites)],
          ["Plan", connection.plan ?? (connection.providerId === "render" ? "Paid instances" : "Unknown")],
          ["Checked", timeAgo(connection.lastVerifiedAt)],
        ]}
      />
      <ul className="pills" aria-label="What this account offers">
        {capabilities(connection).map((item) => (
          <li key={item.text} className={`pill${item.on ? "" : " pill-off"}`}>
            {item.on ? "✓" : "–"} {item.text}
          </li>
        ))}
      </ul>
      {limits && (
        <details className="card-details">
          <summary>Plan limits</summary>
          <Facts
            items={[
              ["Volumes", `${limits.volumeMaxSizeMB} MB each`],
              ["Memory", formatBytes(limits.memoryBytes)],
              ["Projects", limits.projects > 0 ? `${limits.projectCount} of ${limits.projects}` : `${limits.projectCount}, no limit`],
            ]}
          />
        </details>
      )}
      {connection.lastError && <p className="field-error small">{connection.lastError}</p>}
      {connection.warnings.map((warning) => (
        <p key={warning} className="muted small">
          {warning}
        </p>
      ))}
      {canManage && (
        <div className="card-footer">
          <button type="button" className="button-quiet" disabled={check.pending} onClick={() => void check.submit()}>
            {check.pending ? "Checking…" : "Check"}
          </button>
          <button type="button" className="button-quiet" onClick={() => setReplacing((open) => !open)}>
            {connection.providerId === "render" ? "Replace key" : "Replace token"}
          </button>
          <button type="button" className="button-ghost-danger" disabled={connection.sites > 0} title={connection.sites > 0 ? "Delete its sites first" : undefined} onClick={() => setDisconnecting(true)}>
            Disconnect
          </button>
        </div>
      )}
      {replacing && (
        <form
          className="inline-form"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void replace.submit();
          }}
          noValidate
        >
          <Field
            label={connection.providerId === "render" ? "New API key" : "New workspace token"}
            type="password"
            autoComplete="off"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            hint={connection.providerId === "render" ? RENDER_KEY_HELP : TOKEN_HELP}
            error={replace.fields.token}
          />
          <button type="submit" className="button-primary" disabled={replace.pending || !token.trim()}>
            Save
          </button>
        </form>
      )}
      <FormError message={check.error ?? replace.error ?? disconnect.error} />
      <ConfirmDialog
        open={disconnecting}
        title={`Disconnect ${connection.displayName}?`}
        confirmLabel="Disconnect"
        danger
        pending={disconnect.pending}
        onConfirm={() => void disconnect.submit()}
        onClose={() => setDisconnecting(false)}
      >
        <p>
          InstaticKit forgets the {connection.providerId === "render" ? "key" : "token"}. Nothing changes in your{" "}
          {connection.providerId === "render" ? "Render" : "Railway"} account; revoke it there too if you no longer need it.
        </p>
      </ConfirmDialog>
    </li>
  );
}

/**
 * Connecting Render takes two steps: a key can reach several workspaces, so the
 * user chooses the one InstaticKit's sites go in.
 */
export function ConnectRender({ onConnected }: { onConnected: () => void }) {
  const [key, setKey] = useState("");
  const [workspaces, setWorkspaces] = useState<RenderWorkspaceDto[] | null>(null);
  const [ownerId, setOwnerId] = useState("");
  const find = useSubmit(
    useCallback(async () => {
      const found = await api.post<ListResponse<RenderWorkspaceDto>>("/provider-connections/render/workspaces", { token: key });
      setWorkspaces(found.items);
      setOwnerId(found.items[0]?.id ?? "");
    }, [key]),
  );
  const connect = useSubmit(
    useCallback(async () => {
      await api.post("/provider-connections/render", { token: key, ownerId });
      setKey("");
      setWorkspaces(null);
      onConnected();
    }, [key, ownerId, onConnected]),
  );
  return (
    <form
      className="inline-form"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void (workspaces ? connect.submit() : find.submit());
      }}
      noValidate
    >
      <Field
        label="Render API key"
        type="password"
        autoComplete="off"
        autoFocus
        value={key}
        onChange={(event) => {
          setKey(event.target.value);
          setWorkspaces(null);
        }}
        placeholder="API key"
        hint={`${RENDER_KEY_HELP} InstaticKit stores it encrypted and never shows it again.`}
        error={find.fields.token ?? connect.fields.token}
      />
      {workspaces && (
        <SelectField
          label="Workspace for InstaticKit's sites"
          value={ownerId}
          onChange={(event) => setOwnerId(event.target.value)}
          hint={workspaces.length > 1 ? `This key reaches ${workspaces.length} workspaces. InstaticKit will only use the one you choose.` : undefined}
          error={connect.fields.ownerId}
        >
          {workspaces.map((workspace) => (
            <option key={workspace.id} value={workspace.id}>
              {workspace.name} ({workspace.type})
            </option>
          ))}
        </SelectField>
      )}
      <button type="submit" className="button-primary" disabled={find.pending || connect.pending || !key.trim() || (workspaces !== null && !ownerId)}>
        {workspaces ? (connect.pending ? "Connecting…" : "Connect") : find.pending ? "Checking…" : "Find workspaces"}
      </button>
      <FormError message={find.error ?? connect.error} />
    </form>
  );
}

export function ConnectRailway({ onConnected }: { onConnected: () => void }) {
  const [token, setToken] = useState("");
  const connect = useSubmit(
    useCallback(async () => {
      await api.post("/provider-connections/railway", { token });
      setToken("");
      onConnected();
    }, [token, onConnected]),
  );
  return (
    <form
      className="inline-form"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void connect.submit();
      }}
      noValidate
    >
      <Field
        label="Railway workspace token"
        type="password"
        autoComplete="off"
        autoFocus
        value={token}
        onChange={(event) => setToken(event.target.value)}
        placeholder="Workspace token"
        hint={`${TOKEN_HELP} InstaticKit stores it encrypted and never shows it again.`}
        error={connect.fields.token}
      />
      <button type="submit" className="button-primary" disabled={connect.pending || !token.trim()}>
        {connect.pending ? "Checking…" : "Connect"}
      </button>
      <FormError message={connect.error} />
    </form>
  );
}
