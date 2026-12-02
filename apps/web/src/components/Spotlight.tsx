import type { ListResponse, ProjectDto } from "@instatickit/shared";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { api } from "../api";
import { ActivityIcon, CogIcon, HomeIcon, PlusIcon, ProjectsIcon, SearchIcon, ServerIcon } from "./icons";
import { StatusBadge } from "./ui";

type Item = { key: string; group: string; label: string; hint?: ReactNode; icon?: ReactNode; to: string; keywords: string };

const PAGES: Item[] = [
  { key: "p:/", group: "Go to", label: "Dashboard", icon: <HomeIcon />, to: "/", keywords: "home overview" },
  { key: "p:/projects", group: "Go to", label: "Projects", icon: <ProjectsIcon />, to: "/projects", keywords: "sites" },
  { key: "p:/projects/new", group: "Go to", label: "New project", icon: <PlusIcon />, to: "/projects/new", keywords: "create site add" },
  { key: "p:/hosting", group: "Go to", label: "Hosting", icon: <ServerIcon />, to: "/hosting", keywords: "docker hosts railway render accounts infrastructure servers" },
  { key: "p:/activity", group: "Go to", label: "Activity", icon: <ActivityIcon />, to: "/activity", keywords: "operations events history log" },
  { key: "p:/settings", group: "Go to", label: "Settings · Your account", icon: <CogIcon />, to: "/settings", keywords: "password change account profile" },
  { key: "p:/settings/workspace", group: "Go to", label: "Settings · Workspace", icon: <CogIcon />, to: "/settings/workspace", keywords: "base domain name" },
  { key: "p:/settings/members", group: "Go to", label: "Settings · Members", icon: <CogIcon />, to: "/settings/members", keywords: "people team reset password link" },
  { key: "p:/settings/backup", group: "Go to", label: "Settings · Back up & move", icon: <CogIcon />, to: "/settings/backup", keywords: "export import backup move restore" },
];

/** Jump to any project or page from the keyboard (⌘K), like Instatic's spotlight. */
export function Spotlight({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [projects, setProjects] = useState<ProjectDto[]>([]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      setQuery("");
      setSelected(0);
      void api.get<ListResponse<ProjectDto>>("/projects").then((data) => setProjects(data.items), () => undefined);
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  const items = useMemo(() => {
    const projectItems: Item[] = projects.map((project) => ({
      key: `project:${project.id}`,
      group: "Projects",
      label: project.name,
      hint: project.instance ? <StatusBadge status={project.instance.drift.state === "drifted" ? "drifted" : project.instance.status} /> : undefined,
      icon: <ProjectsIcon />,
      to: `/projects/${project.id}`,
      keywords: `${project.slug} ${project.instance?.hostname ?? ""} ${project.instance?.providerId ?? ""}`,
    }));
    const needle = query.trim().toLowerCase();
    const all = [...projectItems, ...PAGES];
    return needle ? all.filter((item) => `${item.label} ${item.keywords}`.toLowerCase().includes(needle)) : all;
  }, [projects, query]);

  const go = (item: Item | undefined) => {
    if (!item) return;
    onClose();
    navigate(item.to);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelected((value) => Math.min(value + 1, items.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelected((value) => Math.max(value - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      go(items[selected]);
    }
  };

  let lastGroup = "";
  return (
    <dialog ref={ref} className="dialog spotlight" aria-label="Search" onClose={onClose} onClick={(event) => event.target === ref.current && onClose()}>
      <div className="spotlight-input">
        <SearchIcon />
        <input
          autoFocus
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelected(0);
          }}
          onKeyDown={onKeyDown}
          placeholder="Search projects and pages"
          aria-label="Search projects and pages"
          role="combobox"
          aria-expanded="true"
          aria-controls="spotlight-results"
        />
        <span className="kbd">esc</span>
      </div>
      {items.length === 0 ? (
        <p className="spotlight-empty">Nothing matches “{query}”.</p>
      ) : (
        <ul className="spotlight-results" id="spotlight-results" role="listbox">
          {items.map((item, index) => {
            const heading = item.group !== lastGroup ? item.group : null;
            lastGroup = item.group;
            return (
              <li key={item.key}>
                {heading && <div className="spotlight-group">{heading}</div>}
                <button type="button" role="option" aria-selected={index === selected} onMouseEnter={() => setSelected(index)} onClick={() => go(item)}>
                  {item.icon}
                  <span className="truncate">{item.label}</span>
                  <span className="hint">{item.hint}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </dialog>
  );
}
