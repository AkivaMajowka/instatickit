import type { AboutResponse, InstaticKitUpdateResponse, ListResponse, OperationSummaryDto } from "@instatickit/shared";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router";
import { operationLabel, timeAgo } from "../format";
import { usePolledResource, useResource } from "../hooks";
import { useSession } from "../session";
import { ActivityIcon, CogIcon, HomeIcon, ProjectsIcon, SearchIcon, ServerIcon, SignOutIcon } from "./icons";
import { Spotlight } from "./Spotlight";

const NAV: { to: string; label: string; icon: ReactNode; end?: boolean }[] = [
  { to: "/", label: "Dashboard", icon: <HomeIcon />, end: true },
  { to: "/projects", label: "Projects", icon: <ProjectsIcon /> },
  { to: "/hosting", label: "Hosting", icon: <ServerIcon /> },
  { to: "/activity", label: "Activity", icon: <ActivityIcon /> },
];

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join("");

/** Closes a popover on outside click or Escape. */
function usePopover() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => !ref.current?.contains(event.target as Node) && setOpen(false);
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return { open, setOpen, ref };
}

/** Operations in progress anywhere in the workspace, so work isn't lost from sight when you navigate away. */
function RunningOperations() {
  const [active] = usePolledResource<ListResponse<OperationSummaryDto>>("/operations?active=true&limit=10", () => true, 4000);
  const { open, setOpen, ref } = usePopover();
  const items = active.state === "ready" ? active.data.items : [];
  if (items.length === 0) return null;
  return (
    <div className="popover-anchor" ref={ref}>
      <button type="button" className="running-pill" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span className="spinner" aria-hidden="true" />
        {items.length} running
      </button>
      {open && (
        <div className="menu" role="menu">
          {items.map((operation) => (
            <Link key={operation.id} className="menu-op" role="menuitem" to={operation.projectId ? `/projects/${operation.projectId}` : "/activity"} onClick={() => setOpen(false)}>
              <span className="spinner" aria-hidden="true" />
              <span className="truncate" style={{ color: "var(--text)" }}>
                {operationLabel(operation.type)}
              </span>
              <span className="small subtle">{operation.status === "queued" ? "Queued" : `Started ${timeAgo(operation.startedAt ?? operation.createdAt)}`}</span>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

function AccountMenu() {
  const { me, signOut } = useSession();
  const { open, setOpen, ref } = usePopover();
  return (
    <div className="popover-anchor" ref={ref}>
      <button type="button" className="avatar-button" aria-label="Account" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span className="avatar">{initials(me.user.name)}</span>
      </button>
      {open && (
        <div className="menu" role="menu">
          <div className="menu-header">
            <strong style={{ color: "var(--text-bright)" }}>{me.user.name}</strong>
            <span className="small subtle" style={{ textTransform: "capitalize" }}>
              {me.role} · {me.workspace.name}
            </span>
          </div>
          <Link to="/settings" role="menuitem" onClick={() => setOpen(false)}>
            <CogIcon />
            Settings
          </Link>
          <button type="button" role="menuitem" onClick={() => void signOut()}>
            <SignOutIcon />
            Sign out
          </button>
          <InstaticKitVersion onNavigate={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}

/** InstaticKit's own version, for bug reports, and the newer one when there is one. */
function InstaticKitVersion({ onNavigate }: { onNavigate: () => void }) {
  const [about] = useResource<AboutResponse>("/about");
  const [update] = useResource<InstaticKitUpdateResponse>("/instatickit/update");
  if (about.state !== "ready") return null;
  return (
    <div className="menu-footer small subtle" title={about.data.commit ? `Commit ${about.data.commit}` : undefined}>
      InstaticKit {about.data.version}
      {update.state === "ready" && update.data.available && update.data.latest && (
        <>
          {" · "}
          <Link to="/settings/updates" onClick={onNavigate}>
            {update.data.latest.version} is out
          </Link>
        </>
      )}
    </div>
  );
}

export function Shell() {
  const { me } = useSession();
  const [searching, setSearching] = useState(false);
  const location = useLocation();
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearching((value) => !value);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => setSearching(false), [location.pathname]);

  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="brand">
          InstaticKit
          <span className="brand-workspace truncate">{me.workspace.name}</span>
        </Link>
        <nav className="topnav" aria-label="Primary">
          {NAV.map((item) => (
            <NavLink key={item.to} to={item.to} end={item.end}>
              {item.icon}
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="topbar-end">
          <RunningOperations />
          <button type="button" className="search-trigger" onClick={() => setSearching(true)} aria-label="Search">
            <SearchIcon />
            <span className="label">Search</span>
            <span className="kbd">{isMac ? "⌘K" : "Ctrl K"}</span>
          </button>
          <NavLink to="/settings" className="button button-ghost button-icon" aria-label="Settings" title="Settings">
            <CogIcon />
          </NavLink>
          <AccountMenu />
        </div>
      </header>
      <div className="sheet">
        <main className="content">
          <Outlet />
        </main>
      </div>
      <Spotlight open={searching} onClose={() => setSearching(false)} />
    </div>
  );
}
