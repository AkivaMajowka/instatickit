import { can, type ActivityEventDto, type HostDto, type ListResponse, type OperationSummaryDto, type ProjectDto, type ProviderConnectionDto } from "@instatickit/shared";
import { useState } from "react";
import { Link } from "react-router";
import { attentionItems } from "../attention";
import { CheckIcon, PlusIcon } from "../components/icons";
import { PageHeader, ProviderChip, Widget } from "../components/ui";
import { count, isSettled, operationLabel, providerName, timeAgo } from "../format";
import { usePolledResource, useResource } from "../hooks";
import { isBehind, useReleases } from "../releases";
import { useSession } from "../session";

const ONBOARDING_KEY = "instatickit.onboarding.dismissed";

function greeting(name: string) {
  const hour = new Date().getHours();
  const part = hour < 5 ? "Good evening" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  return `${part}, ${name.split(/\s+/)[0]}.`;
}

/** The first steps on a fresh install, until they're done or dismissed. */
function Onboarding({ hosts, connections, projects }: { hosts: HostDto[]; connections: ProviderConnectionDto[]; projects: ProjectDto[] }) {
  const { me } = useSession();
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(ONBOARDING_KEY) === "1");
  const hasDocker = hosts.some((host) => host.status !== "revoked");
  const placeReady = hosts.some((host) => host.status === "online") || connections.some((connection) => connection.status === "valid");
  const steps = [
    { done: placeReady, title: "Connect somewhere to run sites", detail: "A Docker server you control, or a Railway or Render account.", to: "/hosting", action: "Open Hosting" },
    ...(hasDocker ? [{ done: Boolean(me.workspace.baseDomain), title: "Set a base domain for Docker sites", detail: "Sites get addresses like site.sites.example.com.", to: "/settings/workspace", action: "Workspace settings" }] : []),
    { done: projects.length > 0, title: "Create your first site", detail: "InstaticKit installs Instatic with its own database, media and key.", to: "/projects/new", action: "New project" },
  ];
  const done = steps.filter((step) => step.done).length;
  if (dismissed || done === steps.length) return null;
  return (
    <Widget
      title="Get started"
      tint="mint"
      action={
        <button
          type="button"
          className="button-ghost button-sm"
          onClick={() => {
            localStorage.setItem(ONBOARDING_KEY, "1");
            setDismissed(true);
          }}
        >
          Hide
        </button>
      }
    >
      <div className="onboarding">
        <div className="progress" aria-label={`${done} of ${steps.length} done`}>
          <span style={{ width: `${(done / steps.length) * 100}%` }} />
        </div>
        <ol>
          {steps.map((step) => (
            <li key={step.title} className={step.done ? "done" : undefined}>
              <span className="step-check" aria-hidden="true">
                ✓
              </span>
              <div>
                <strong>{step.title}</strong>
                <p className="small subtle">{step.detail}</p>
              </div>
              {!step.done && (
                <Link to={step.to} className="button button-quiet button-sm">
                  {step.action}
                </Link>
              )}
            </li>
          ))}
        </ol>
      </div>
    </Widget>
  );
}

export function Dashboard() {
  const { me } = useSession();
  const [projects] = usePolledResource<ListResponse<ProjectDto>>("/projects", (data) => data.items.some((project) => project.instance?.activeOperationId), 4000);
  const [hosts] = useResource<ListResponse<HostDto>>("/hosts");
  const [connections] = useResource<ListResponse<ProviderConnectionDto>>("/provider-connections");
  const [events] = useResource<ListResponse<ActivityEventDto>>("/activity?limit=8");
  const [operations] = usePolledResource<ListResponse<OperationSummaryDto>>("/operations?limit=8", (data) => data.items.some((operation) => !isSettled(operation.status)), 4000);
  const releases = useReleases();

  const projectList = projects.state === "ready" ? projects.data.items : [];
  const hostList = hosts.state === "ready" ? hosts.data.items.filter((host) => host.status !== "revoked") : [];
  const connectionList = connections.state === "ready" ? connections.data.items.filter((connection) => connection.status !== "disconnected") : [];
  const latest = releases?.latest ?? null;
  const ready = projects.state === "ready" && hosts.state === "ready" && connections.state === "ready";

  const attention = ready ? attentionItems(projectList, hostList, connectionList, latest) : [];
  const urgent = attention.filter((item) => item.level !== "info");
  const live = projectList.filter((project) => project.instance);
  const running = live.filter((project) => project.instance?.status === "running").length;
  const behind = live.filter((project) => isBehind(project.instance!.instaticVersion, latest));
  const dockerSites = live.filter((project) => project.instance?.providerId === "docker" && project.instance.imageDigest);
  const backedUp = dockerSites.filter((project) => project.instance?.lastBackupAt && Date.now() - Date.parse(project.instance.lastBackupAt) < 7 * 864e5);
  const byProvider = (["docker", "railway", "render"] as const).map((id) => ({ id, count: live.filter((project) => project.instance?.providerId === id).length }));
  const projectName = (id: string | null) => projectList.find((project) => project.id === id)?.name;

  // One recent-activity feed: operations (what ran) and events (who did what), newest first.
  const feed = [
    ...(operations.state === "ready"
      ? operations.data.items.map((operation) => ({
          key: `op:${operation.id}`,
          at: operation.createdAt,
          kind: operation.status === "succeeded" ? "ok" : operation.status === "failed" || operation.status === "needs_attention" ? "danger" : isSettled(operation.status) ? "" : "busy",
          text: (
            <>
              {operationLabel(operation.type)}
              {operation.projectId && projectName(operation.projectId) && (
                <>
                  {" · "}
                  <Link to={`/projects/${operation.projectId}`}>{projectName(operation.projectId)}</Link>
                </>
              )}
              <span className="subtle"> {operation.status === "succeeded" ? "" : `· ${operation.status.replace("_", " ")}`}</span>
            </>
          ),
        }))
      : []),
    ...(events.state === "ready"
      ? events.data.items
          .filter((event) => event.eventType !== "auth.login")
          .map((event) => ({ key: `ev:${event.id}`, at: event.createdAt, kind: "", text: <>{event.summary}</> }))
      : []),
  ]
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at))
    .slice(0, 8);

  return (
    <>
      <PageHeader
        title={greeting(me.user.name)}
        description="Your sites at a glance: what needs you, where everything runs, and what changed."
        actions={
          can(me.role, "projects:deploy") && (
            <Link to="/projects/new" className="button button-quiet">
              <PlusIcon />
              New project
            </Link>
          )
        }
      />

      {ready && <Onboarding hosts={hostList} connections={connectionList} projects={projectList} />}

      <div className="section-head">
        <h2>
          Overview <span className="count">{count(live.length, "site")}</span>
        </h2>
      </div>

      <div className="tiles">
        <Link to="/projects" className="widget widget-link tint-violet span-3">
          <h2 className="widget-title">Sites</h2>
          <span className="kpi">{live.length}</span>
          <span className="kpi-sub">{running} running</span>
        </Link>
        <Link to={urgent.length ? "#attention" : "/projects"} className={`widget widget-link span-3 ${urgent.length ? "tint-red" : "tint-mint"}`}>
          <h2 className="widget-title">Need attention</h2>
          <span className="kpi">{urgent.length}</span>
          <span className="kpi-sub">{urgent.length ? `${attention.filter((item) => item.level === "danger").length} urgent` : "all clear"}</span>
        </Link>
        <Link to="/projects?filter=updates" className="widget widget-link tint-blue span-3">
          <h2 className="widget-title">Updates</h2>
          <span className="kpi">{behind.length}</span>
          <span className="kpi-sub">{latest ? `latest Instatic ${latest}` : releases?.error ? "couldn't check" : "checking…"}</span>
        </Link>
        <Link to="/projects?filter=docker" className="widget widget-link tint-peach span-3">
          <h2 className="widget-title">Backed up this week</h2>
          <span className="kpi">
            {backedUp.length}
            <span className="subtle" style={{ fontSize: "0.5em" }}>
              {" "}
              / {dockerSites.length}
            </span>
          </span>
          <span className="kpi-sub">Docker sites</span>
        </Link>

        <section className="widget tint-red span-7" id="attention">
          <div className="widget-head">
            <h2 className="widget-title">Needs attention</h2>
          </div>
          {!ready ? (
            <p className="subtle">Checking…</p>
          ) : attention.length === 0 ? (
            <p className="all-clear">
              <CheckIcon /> Everything is running as it should.
            </p>
          ) : (
            <ul className="attention">
              {attention.slice(0, 8).map((item) => (
                <li key={item.key}>
                  <span className={`sdot sdot-${item.level}`} aria-label={item.level === "danger" ? "Urgent" : item.level === "warn" ? "Needs you" : "Suggestion"} />
                  <div className="truncate" style={{ whiteSpace: "normal" }}>
                    <strong>{item.title}</strong>
                    {item.detail && <p>{item.detail}</p>}
                  </div>
                  <Link to={item.to} className="button button-quiet button-sm">
                    {item.action}
                  </Link>
                </li>
              ))}
              {attention.length > 8 && <li className="small subtle">and {attention.length - 8} more</li>}
            </ul>
          )}
        </section>

        <section className="widget tint-blue span-5">
          <div className="widget-head">
            <h2 className="widget-title">Where sites run</h2>
            <Link to="/hosting" className="button button-ghost button-sm">
              Manage
            </Link>
          </div>
          {live.length > 0 && (
            <div className="project-meta">
              {byProvider
                .filter((entry) => entry.count)
                .map((entry) => (
                  <ProviderChip key={entry.id} providerId={entry.id} label={`${providerName(entry.id)} ${entry.count}`} />
                ))}
            </div>
          )}
          {live.length > 0 && (
            <div className="progress" style={{ display: "flex", gap: 2, background: "transparent", height: 6 }} aria-hidden="true">
              {byProvider
                .filter((entry) => entry.count)
                .map((entry) => (
                  <span key={entry.id} style={{ flex: entry.count, background: `var(--id-${entry.id})` }} />
                ))}
            </div>
          )}
          {hostList.length + connectionList.length === 0 ? (
            <p className="subtle">Nothing connected yet.</p>
          ) : (
            <ul className="status-list">
              {hostList.map((host) => (
                <li key={host.id}>
                  <span className={`sdot ${host.status === "online" && host.connected ? "sdot-ok" : host.status === "pending_enrollment" ? "sdot-warn" : "sdot-danger"}`} />
                  <span className="truncate">{host.name}</span>
                  <span className="small">
                    Docker · {host.status === "online" && host.connected ? "Online" : host.status === "pending_enrollment" ? "Waiting for agent" : `Offline ${timeAgo(host.lastSeenAt)}`} ·{" "}
                    {count(projectList.filter((project) => project.instance?.hostId === host.id).length, "site")}
                  </span>
                </li>
              ))}
              {connectionList.map((connection) => (
                <li key={connection.id}>
                  <span className={`sdot ${connection.status === "valid" ? "sdot-ok" : "sdot-danger"}`} />
                  <span className="truncate">{connection.displayName.replace(`${providerName(connection.providerId)} · `, "")}</span>
                  <span className="small">
                    {providerName(connection.providerId)} · {connection.status === "valid" ? connection.plan ?? "Connected" : "Key rejected"} · {count(connection.sites, "site")}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="widget tint-peach span-7">
          <div className="widget-head">
            <h2 className="widget-title">Recent activity</h2>
            <Link to="/activity" className="button button-ghost button-sm">
              All activity
            </Link>
          </div>
          {feed.length === 0 ? (
            <p className="subtle">Nothing has happened yet.</p>
          ) : (
            <ul className="feed">
              {feed.map((entry) => (
                <li key={entry.key}>
                  <span className={`feed-icon ${entry.kind ? `feed-icon-${entry.kind}` : ""}`} aria-hidden="true">
                    {entry.kind === "busy" ? <span className="spinner" /> : entry.kind === "danger" ? "!" : entry.kind === "ok" ? <CheckIcon /> : "•"}
                  </span>
                  <span className="truncate">{entry.text}</span>
                  <span>{timeAgo(entry.at)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="widget tint-mint span-5">
          <div className="widget-head">
            <h2 className="widget-title">Instatic</h2>
            {releases?.items[0] && (
              <a href={releases.items[0].url} target="_blank" rel="noopener noreferrer" className="button button-ghost button-sm">
                Release notes
              </a>
            )}
          </div>
          {latest ? (
            <>
              <span className="kpi">{latest}</span>
              <span className="kpi-sub">
                released {timeAgo(releases!.items[0]!.publishedAt)} · {live.length - behind.length} of {count(live.length, "site")} on it
              </span>
              {behind.length > 0 && (
                <ul className="status-list">
                  {behind.slice(0, 4).map((project) => (
                    <li key={project.id}>
                      <span className="sdot sdot-info" />
                      <Link to={`/projects/${project.id}?tab=settings`} className="truncate">
                        {project.name}
                      </Link>
                      <span className="small mono">{project.instance!.instaticVersion}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <p className="subtle">{releases?.error ?? "Checking for releases…"}</p>
          )}
        </section>
      </div>
    </>
  );
}
