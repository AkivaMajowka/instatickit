import { DEFAULT_INSTALL_DIR, INSTALL_SCRIPT_URL, can, type CreateHostResponse, type EnrollmentDto, type HostDto, type ListResponse, type ProjectDto, type ProviderConnectionDto } from "@instatickit/shared";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api";
import { ConnectRailway, ConnectRender, ConnectionCard } from "../components/HostingProviders";
import { PlusIcon } from "../components/icons";
import { ConfirmDialog, CopyField, EmptyState, Facts, Field, FormError, Modal, PageHeader, ProviderChip, StatusBadge } from "../components/ui";
import { formatBytes, timeAgo } from "../format";
import { usePolledResource, useResource, useSubmit } from "../hooks";
import { useSession } from "../session";

const CHECK_ICONS = { pass: "✓", warn: "!", fail: "✕" } as const;

function Enrollment({ enrollment, hostName, reconnect = false }: { enrollment: EnrollmentDto; hostName: string; reconnect?: boolean }) {
  // --replace: a reconnect gives the server's agent a new identity, even if it still has its old one.
  const replace = reconnect ? " --replace" : "";
  return (
    <section className="panel callout">
      <h2>{reconnect ? `Reconnect ${hostName}` : `Connect ${hostName}`}</h2>
      <p>
        {reconnect
          ? "Run this on the server to give its agent a new identity. The agent connected now stops working, and the sites stay attached. "
          : "Run this on the server, as root. "}
        The token works once and expires {timeAgo(enrollment.expiresAt)}; it's shown only now.
      </p>
      <CopyField
        label="On the server: installs Docker if it's missing, then starts and connects the agent"
        value={`curl -fsSL ${INSTALL_SCRIPT_URL} | sudo sh -s -- --agent --url ${enrollment.instaticKitUrl} --token ${enrollment.token}${replace}`}
      />
      <CopyField
        label={`The server InstaticKit runs on connects by itself. If it hasn't, run this in the folder InstaticKit is installed in (${DEFAULT_INSTALL_DIR} unless you chose another)`}
        value={`docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec agent instatickit-agent enroll --token ${enrollment.token}${replace}${
          reconnect ? " && docker compose -f deploy/docker-compose.yml --env-file deploy/.env restart agent" : ""
        }`}
      />
      <p className="field-hint">The agent connects out to InstaticKit, so the server needs no open port for it. It is the only component with Docker access.</p>
    </section>
  );
}

/** "Ubuntu 24.04.5 LTS · amd64 · Docker 29.9.3", as much of it as the agent reported. */
const systemLabel = (host: HostDto) => [host.os, host.architecture, host.dockerVersion ? `Docker ${host.dockerVersion}` : null].filter(Boolean).join(" · ");

function HostCard({ host, sites, onChanged }: { host: HostDto; sites: number; onChanged: () => void }) {
  const { me } = useSession();
  const canManage = can(me.role, "hosts:manage");
  const [removing, setRemoving] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [enrollment, setEnrollment] = useState<EnrollmentDto | null>(null);
  const [checking, setChecking] = useState(false);
  const notes = host.lastPreflight?.checks.filter((item) => item.status !== "pass").length ?? 0;

  const check = useSubmit(
    useCallback(async () => {
      setChecking(true);
      const { operationId } = await api.post<{ operationId: string }>(`/hosts/${host.id}/test`);
      // Wait for the check to finish, then show its results.
      for (let attempt = 0; attempt < 120; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const operation = await api.get<{ status: string }>(`/operations/${operationId}`);
        if (!["queued", "running"].includes(operation.status)) break;
      }
      setChecking(false);
      onChanged();
    }, [host.id, onChanged]),
  );
  const token = useSubmit(
    useCallback(async () => {
      setEnrollment((await api.post<{ enrollment: EnrollmentDto }>(`/hosts/${host.id}/enrollment-token`)).enrollment);
      setReconnecting(false);
    }, [host.id]),
  );
  const remove = useSubmit(
    useCallback(async () => {
      await api.post(`/hosts/${host.id}/revoke`);
      setRemoving(false);
      onChanged();
    }, [host.id, onChanged]),
  );

  return (
    <li className="panel place-card">
      <div className="panel-head" style={{ alignItems: "flex-start" }}>
        <div className="place-card-title">
          <strong className="truncate">{host.name}</strong>
          <span className="place-card-sub">
            <ProviderChip providerId="docker" label="Docker server" />
            {systemLabel(host) && <span className="truncate subtle">{systemLabel(host)}</span>}
          </span>
        </div>
        <StatusBadge status={host.status === "online" && !host.connected ? "offline" : host.status} />
      </div>

      {host.status === "pending_enrollment" && (
        <>
          <p className="muted">Waiting for the agent on this host to enroll.</p>
          {enrollment && <Enrollment enrollment={enrollment} hostName={host.name} />}
        </>
      )}

      {host.status !== "pending_enrollment" && enrollment && <Enrollment enrollment={enrollment} hostName={host.name} reconnect />}

      {host.status !== "pending_enrollment" && (
        <Facts
          items={[
            ["Sites", String(sites)],
            ["Free disk", formatBytes(host.availableDiskBytes)],
            ["Last seen", timeAgo(host.lastSeenAt)],
          ]}
        />
      )}

      {host.lastPreflight && (
        <details className="card-details" open={notes > 0 || !host.lastPreflight.ok}>
          <summary>
            <span className={`sdot ${!host.lastPreflight.ok ? "sdot-danger" : notes > 0 ? "sdot-warn" : "sdot-ok"}`} aria-hidden="true" />
            <span>
              {!host.lastPreflight.ok ? "Cannot run Instatic" : notes > 0 ? `Can run Instatic · ${notes} note${notes === 1 ? "" : "s"}` : "Can run Instatic"}
              <span className="subtle"> · checked {timeAgo(host.lastPreflight.at)}</span>
            </span>
          </summary>
          <ul className="checks">
            {host.lastPreflight.checks.map((item) => (
              <li key={item.key} className={`check check-${item.status}`}>
                <span aria-hidden="true">{CHECK_ICONS[item.status]}</span>
                <span className="visually-hidden">{item.status}: </span>
                {item.message}
              </li>
            ))}
          </ul>
        </details>
      )}

      <FormError message={check.error ?? token.error ?? remove.error} />
      {canManage && host.status === "pending_enrollment" && (
        <div className="card-footer">
          <button type="button" className="button-quiet" disabled={token.pending} onClick={() => void token.submit()}>
            New enrollment token
          </button>
          <button type="button" className="button-ghost-danger" onClick={() => setRemoving(true)}>
            Remove…
          </button>
        </div>
      )}
      {canManage && (host.status === "online" || host.status === "offline") && (
        <div className="card-footer">
          {host.status === "online" && host.connected && (
            <button type="button" className="button-quiet" disabled={checking} onClick={() => void check.submit()}>
              {checking ? "Checking…" : "Run check"}
            </button>
          )}
          <button type="button" className="button-quiet" onClick={() => setReconnecting(true)}>
            Reconnect…
          </button>
          <button type="button" className="button-ghost-danger" onClick={() => setRemoving(true)}>
            Remove…
          </button>
        </div>
      )}

      <ConfirmDialog
        open={reconnecting}
        title={`Reconnect ${host.name}?`}
        confirmLabel="Show the command"
        pending={token.pending}
        onConfirm={() => void token.submit()}
        onClose={() => setReconnecting(false)}
      >
        <p>
          For when the agent on this server lost its data or was reinstalled. You get a one-time command to run on the server: it
          gives the agent a new identity, the one connected now stops working, and the server's sites stay attached.
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={removing}
        title={`Remove ${host.name}?`}
        confirmLabel="Remove server"
        danger
        pending={remove.pending}
        onConfirm={() => void remove.submit()}
        onClose={() => setRemoving(false)}
      >
        {host.status === "pending_enrollment" ? (
          <p>No agent has connected yet. Its connection command stops working. Nothing changes on the server.</p>
        ) : (
          <p>
            The agent on this server is locked out immediately and its pending work is cancelled. Nothing on the server is
            deleted: sites keep running, but InstaticKit can no longer manage them.
          </p>
        )}
      </ConfirmDialog>
    </li>
  );
}

type Adding = "docker" | "railway" | "render";

const OPTIONS: { id: Adding; name: string; summary: string; features: { text: string; tone?: "no" | "warn" }[] }[] = [
  {
    id: "docker",
    name: "Docker server",
    summary: "A server you control. InstaticKit's agent runs on it.",
    features: [{ text: "Sites private until setup is finished" }, { text: "Backups, restore and custom domains" }, { text: "You run and pay for the server", tone: "warn" }],
  },
  {
    id: "railway",
    name: "Railway",
    summary: "Each site is a Railway project with a volume.",
    features: [{ text: "Nothing to run yourself" }, { text: "FREE plan: one site, which sleeps when idle", tone: "warn" }, { text: "Custom domains on Hobby and Pro; backups on Pro" }],
  },
  {
    id: "render",
    name: "Render",
    summary: "Each site is a Render web service with a disk.",
    features: [{ text: "Nothing to run yourself" }, { text: "Custom domains and daily disk snapshots" }, { text: "Paid instance and disk, billed by Render", tone: "warn" }],
  },
];

/**
 * Everywhere sites run, on one page (feasibility doc §27): every connected
 * Docker server and hosting account as an equal card, then the ways to add
 * one, each opening its own form.
 */
export function Hosting() {
  const { me } = useSession();
  const canManage = can(me.role, "hosts:manage");
  const [hosts, reloadHosts] = usePolledResource<ListResponse<HostDto>>("/hosts", (data) => data.items.some((host) => host.status === "pending_enrollment"), 3000);
  const [connections, reloadConnections] = useResource<ListResponse<ProviderConnectionDto>>("/provider-connections");
  const [projects] = useResource<ListResponse<ProjectDto>>("/projects");
  const [adding, setAdding] = useState<Adding | null>(null);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<CreateHostResponse | null>(null);

  const hostList = hosts.state === "ready" ? hosts.data.items.filter((host) => host.status !== "revoked") : [];
  const accountList = connections.state === "ready" ? connections.data.items.filter((connection) => connection.status !== "disconnected") : [];
  const sitesOn = (hostId: string) => (projects.state === "ready" ? projects.data.items.filter((project) => project.instance?.hostId === hostId).length : 0);
  const connectedCount = (id: Adding) => (id === "docker" ? hostList.length : accountList.filter((connection) => connection.providerId === id).length);
  const total = hostList.length + accountList.length;
  const loading = hosts.state === "loading" || connections.state === "loading";

  const close = () => {
    setAdding(null);
    setCreated(null);
    setName("");
  };
  const addHost = useSubmit(
    useCallback(async () => {
      setCreated(await api.post<CreateHostResponse>("/hosts", { name }));
      reloadHosts();
    }, [name, reloadHosts]),
  );
  const accountConnected = useCallback(() => {
    close();
    reloadConnections();
  }, [reloadConnections]);

  return (
    <>
      <PageHeader title="Hosting" description="Everywhere your sites run: Docker servers with InstaticKit's agent, and Railway and Render accounts. Hosting costs stay on your own accounts." />

      {hosts.state === "error" && <FormError message={hosts.error.message} />}
      {connections.state === "error" && <FormError message={connections.error.message} />}

      {total > 0 && (
        <>
          <div className="section-head">
            <h2>
              Connected <span className="count">{total}</span>
            </h2>
          </div>
          <ul className="place-grid">
            {hostList.map((host) => (
              <HostCard key={host.id} host={host} sites={sitesOn(host.id)} onChanged={reloadHosts} />
            ))}
            {accountList.map((connection) => (
              <ConnectionCard key={connection.id} connection={connection} onChanged={reloadConnections} />
            ))}
          </ul>
        </>
      )}

      {!loading && canManage && (
        <>
          <div className="section-head" style={{ marginTop: total > 0 ? "0.75rem" : 0 }}>
            <h2>{total > 0 ? "Add another place to run sites" : "Choose where your sites run"}</h2>
          </div>
          <div className="option-grid">
            {OPTIONS.map((option) => (
              <button key={option.id} type="button" className="choice" onClick={() => setAdding(option.id)}>
                <span className="project-card-head">
                  <strong>{option.name}</strong>
                  <ProviderChip providerId={option.id} label={`${connectedCount(option.id)} connected`} />
                </span>
                <span className="small">{option.summary}</span>
                <ul className="choice-features">
                  {option.features.map((feature) => (
                    <li key={feature.text} className={feature.tone}>
                      {feature.text}
                    </li>
                  ))}
                </ul>
                <span className="option-cta">
                  <PlusIcon /> Add {option.id === "docker" ? "a server" : `a ${option.name} account`}
                </span>
              </button>
            ))}
          </div>
        </>
      )}
      {!loading && !canManage && total === 0 && (
        <EmptyState title="Nothing is connected yet">
          <p>An owner or admin connects the places sites run.</p>
        </EmptyState>
      )}

      <Modal open={adding === "docker"} title={created ? `Connect ${created.host.name}` : "Add a Docker server"} onClose={close} wide>
        {created ? (
          <>
            <Enrollment enrollment={created.enrollment} hostName={created.host.name} />
            <p className="small subtle">This card stays on Hosting, waiting, until the agent enrolls. You can close this.</p>
          </>
        ) : (
          <form
            className="stack-form"
            onSubmit={(event: FormEvent) => {
              event.preventDefault();
              void addHost.submit();
            }}
            noValidate
          >
            <p>Name the server, then run the command InstaticKit shows on it. The agent connects out, so the server needs no open port.</p>
            <Field label="Server name" value={name} onChange={(event) => setName(event.target.value)} placeholder="For example, vps-1" autoFocus error={addHost.fields.name} />
            <FormError message={addHost.error} />
            <div className="form-actions">
              <button type="submit" className="button-primary" disabled={addHost.pending || !name.trim()}>
                {addHost.pending ? "Adding…" : "Add server"}
              </button>
            </div>
          </form>
        )}
      </Modal>
      <Modal open={adding === "railway"} title="Connect a Railway workspace" onClose={close}>
        <ConnectRailway onConnected={accountConnected} />
      </Modal>
      <Modal open={adding === "render"} title="Connect a Render workspace" onClose={close}>
        <ConnectRender onConnected={accountConnected} />
      </Modal>
    </>
  );
}
