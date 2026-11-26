import { can, type InstanceDto, type ListResponse, type ProjectDto } from "@instatickit/shared";
import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { ExternalIcon, GridIcon, ListIcon, PlusIcon, SearchIcon } from "../components/icons";
import { EmptyState, FormError, PageHeader, ProviderChip, StatusBadge } from "../components/ui";
import { timeAgo } from "../format";
import { usePolledResource } from "../hooks";
import { isBehind, useReleases } from "../releases";
import { useSession } from "../session";

type View = "grid" | "list";
const VIEW_KEY = "instatickit.projects.view";

function NewProjectLink() {
  return (
    <Link to="/projects/new" className="button button-primary">
      <PlusIcon />
      New project
    </Link>
  );
}

/** What the card's badge says: changes made outside InstaticKit outrank the site's own status. */
const shownStatus = (instance: InstanceDto) => (instance.drift.state === "drifted" ? "drifted" : instance.status);
const needsAttention = (instance: InstanceDto | null) =>
  Boolean(instance && (instance.drift.state === "drifted" || instance.status === "failed" || instance.status === "degraded"));
const isLive = (instance: InstanceDto | null): instance is InstanceDto =>
  Boolean(instance && (instance.status === "running" || instance.status === "awaiting_setup") && instance.publicUrl);
const address = (instance: InstanceDto) => (instance.publicUrl ? new URL(instance.publicUrl).host : instance.hostname);

function SiteActions({ project }: { project: ProjectDto }) {
  const instance = project.instance;
  if (instance?.status === "awaiting_setup" && instance.setupState === "gated") {
    return (
      <Link to={`/projects/${project.id}`} className="button button-primary button-sm">
        Finish setup
      </Link>
    );
  }
  if (!isLive(instance)) {
    return (
      <Link to={`/projects/${project.id}`} className="button button-quiet button-sm">
        {project.instance?.status === "failed" ? "See what happened" : "View project"}
      </Link>
    );
  }
  return (
    <>
      <a className="button button-quiet button-sm" href={instance.adminUrl ?? undefined} target="_blank" rel="noopener noreferrer">
        Open admin
      </a>
      <a className="button button-ghost button-sm" href={instance.publicUrl ?? undefined} target="_blank" rel="noopener noreferrer">
        Visit site
        <ExternalIcon />
      </a>
    </>
  );
}

function ProjectCard({ project, latest }: { project: ProjectDto; latest: string | null }) {
  const instance = project.instance;
  return (
    <li className="project-card">
      <div className="project-card-head">
        <h2>
          <Link to={`/projects/${project.id}`}>{project.name}</Link>
        </h2>
        {instance && <StatusBadge status={shownStatus(instance)} />}
      </div>
      {instance?.hostname && <p className="project-address">{address(instance)}</p>}
      <div>
        {instance?.drift.state === "drifted" && <p className="field-error">{instance.drift.problems[0]?.message ?? instance.drift.detail}</p>}
        {instance && (
          <p className="project-meta">
            <ProviderChip providerId={instance.providerId} />
            <span>Instatic {instance.instaticVersion}</span>
            {isBehind(instance.instaticVersion, latest) && <span className="badge badge-update">Update {latest}</span>}
            {instance.health === "healthy" && instance.lastHealthyAt && <span>Healthy {timeAgo(instance.lastHealthyAt)}</span>}
            {instance.health === "unhealthy" && <span>Not responding</span>}
          </p>
        )}
      </div>
      <div className="card-actions">
        <SiteActions project={project} />
      </div>
    </li>
  );
}

function ProjectTable({ projects, latest }: { projects: ProjectDto[]; latest: string | null }) {
  return (
    <table className="project-table">
      <thead>
        <tr>
          <th>Project</th>
          <th>Status</th>
          <th className="hide-sm">Runs on</th>
          <th className="hide-sm">Instatic</th>
          <th className="hide-sm">Address</th>
          <th>
            <span className="visually-hidden">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {projects.map((project) => {
          const instance = project.instance;
          return (
            <tr key={project.id}>
              <td>
                <Link className="row-link" to={`/projects/${project.id}`}>
                  {project.name}
                </Link>
              </td>
              <td>{instance && <StatusBadge status={shownStatus(instance)} />}</td>
              <td className="hide-sm">{instance && <ProviderChip providerId={instance.providerId} />}</td>
              <td className="hide-sm muted">
                {instance?.instaticVersion}
                {instance && isBehind(instance.instaticVersion, latest) && (
                  <>
                    {" "}
                    <span className="badge badge-update">Update</span>
                  </>
                )}
              </td>
              <td className="hide-sm">{instance?.hostname && <span className="project-address">{address(instance)}</span>}</td>
              <td className="actions-cell">
                <div className="header-actions" style={{ justifyContent: "flex-end" }}>
                  <SiteActions project={project} />
                </div>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

const FILTERS = [
  ["all", "All"],
  ["attention", "Needs attention"],
  ["setup", "Awaiting setup"],
  ["updates", "Updates"],
  ["docker", "Docker"],
  ["railway", "Railway"],
  ["render", "Render"],
] as const;
type Filter = (typeof FILTERS)[number][0];

export function Projects() {
  const { me } = useSession();
  const [projects] = usePolledResource<ListResponse<ProjectDto>>("/projects", (data) =>
    data.items.some((project) => project.instance?.activeOperationId),
  );
  const releases = useReleases();
  const latest = releases?.latest ?? null;
  const canCreate = can(me.role, "projects:deploy");
  const [params, setParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const [view, setView] = useState<View>(() => (localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid"));
  const chooseView = (next: View) => {
    setView(next);
    localStorage.setItem(VIEW_KEY, next);
  };
  const filter = (FILTERS.find(([id]) => id === params.get("filter"))?.[0] ?? "all") as Filter;
  const chooseFilter = (next: Filter) => setParams(next === "all" ? {} : { filter: next }, { replace: true });

  const items = projects.state === "ready" ? projects.data.items : [];
  const matches = (project: ProjectDto, which: Filter) => {
    const instance = project.instance;
    switch (which) {
      case "all":
        return true;
      case "attention":
        return needsAttention(instance) || Boolean(instance?.domainsNeedingAttention);
      case "setup":
        return instance?.status === "awaiting_setup";
      case "updates":
        return Boolean(instance && isBehind(instance.instaticVersion, latest));
      default:
        return instance?.providerId === which;
    }
  };
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return items
      .filter((project) => matches(project, filter))
      .filter((project) => !needle || [project.name, project.slug, project.instance?.hostname ?? "", project.instance?.publicUrl ?? ""].some((value) => value.toLowerCase().includes(needle)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, query, filter, latest]);
  const visibleFilters = FILTERS.filter(([id]) => id === "all" || items.some((project) => matches(project, id)) || id === filter);

  return (
    <>
      <PageHeader
        title="Projects"
        description="Every Instatic site in this workspace, where it runs, and whether it is healthy."
        actions={canCreate && items.length > 0 ? <NewProjectLink /> : null}
      />

      {projects.state === "loading" && <p className="muted">Loading projects…</p>}
      {projects.state === "error" && <FormError message={projects.error.message} />}

      {projects.state === "ready" && items.length === 0 && (
        <EmptyState title="No projects yet" action={canCreate ? <NewProjectLink /> : undefined}>
          <p>
            A project is one website. InstaticKit creates its own Instatic installation, with its own database, media and secret key, on a
            Docker host you control or in your Railway or Render account.
          </p>
        </EmptyState>
      )}

      {items.length > 0 && (
        <>
          <div className="toolbar">
            <label className="search">
              <span className="visually-hidden">Search projects</span>
              <SearchIcon />
              <input type="search" placeholder="Search by name or address" value={query} onChange={(event) => setQuery(event.target.value)} />
            </label>
            <div className="segmented" role="group" aria-label="View">
              <button type="button" aria-pressed={view === "grid"} onClick={() => chooseView("grid")} aria-label="Cards" title="Cards">
                <GridIcon />
              </button>
              <button type="button" aria-pressed={view === "list"} onClick={() => chooseView("list")} aria-label="List" title="List">
                <ListIcon />
              </button>
            </div>
          </div>
          <div className="filters" role="group" aria-label="Filter projects">
            {visibleFilters.map(([id, label]) => (
              <button key={id} type="button" aria-pressed={filter === id} onClick={() => chooseFilter(id)}>
                {label}
                <span className="count">{items.filter((project) => matches(project, id)).length}</span>
              </button>
            ))}
          </div>

          {shown.length === 0 ? (
            <p className="muted">{query ? `No projects match “${query}”.` : "No projects in this view."}</p>
          ) : view === "list" ? (
            <ProjectTable projects={shown} latest={latest} />
          ) : (
            <ul className="project-list">
              {shown.map((project) => (
                <ProjectCard key={project.id} project={project} latest={latest} />
              ))}
            </ul>
          )}
        </>
      )}
    </>
  );
}
