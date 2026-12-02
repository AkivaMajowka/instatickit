import type { ActivityEventDto, ListResponse, OperationSummaryDto, ProjectDto } from "@instatickit/shared";
import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { CheckIcon } from "../components/icons";
import { EmptyState, FormError, PageHeader } from "../components/ui";
import { duration, isSettled, operationLabel, statusLabel, timeAgo } from "../format";
import { usePolledResource, useResource } from "../hooks";

type Entry = { key: string; at: string; kind: "op" | "event"; tone: "ok" | "danger" | "busy" | ""; text: ReactNode; meta: string };
const FILTERS = [
  ["all", "All"],
  ["op", "Operations"],
  ["failed", "Failures"],
  ["event", "Changes"],
] as const;
type Filter = (typeof FILTERS)[number][0];

function dayLabel(iso: string) {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date(Date.now() - 864e5);
  if (date.toDateString() === today.toDateString()) return "Today";
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

/**
 * Everything that happened, in one feed (feasibility doc §26): operations
 * (what InstaticKit did, with their outcome) and events (who changed what).
 */
export function Activity() {
  const [operations] = usePolledResource<ListResponse<OperationSummaryDto>>("/operations?limit=100", (data) => data.items.some((operation) => !isSettled(operation.status)), 3000);
  const [events] = useResource<ListResponse<ActivityEventDto>>("/activity?limit=100");
  const [projects] = useResource<ListResponse<ProjectDto>>("/projects");
  const [filter, setFilter] = useState<Filter>("all");
  const projectName = (id: string | null) => (id && projects.state === "ready" ? projects.data.items.find((project) => project.id === id)?.name : null) ?? null;

  const entries: Entry[] = [
    ...(operations.state === "ready"
      ? operations.data.items.map((operation): Entry => {
          const name = projectName(operation.projectId);
          const tone = operation.status === "succeeded" ? "ok" : operation.status === "failed" || operation.status === "needs_attention" ? "danger" : isSettled(operation.status) ? "" : "busy";
          return {
            key: `op:${operation.id}`,
            at: operation.startedAt ?? operation.createdAt,
            kind: "op",
            tone,
            text: (
              <>
                {operationLabel(operation.type)}
                {name && operation.projectId && (
                  <>
                    <span className="subtle"> · </span>
                    <Link to={`/projects/${operation.projectId}`}>{name}</Link>
                  </>
                )}
                {operation.status !== "succeeded" && <span className="subtle"> · {statusLabel(operation.status)}</span>}
                {operation.errorMessage && tone === "danger" && <p className="small subtle">{operation.errorMessage}</p>}
              </>
            ),
            meta: isSettled(operation.status) ? `${duration(operation.startedAt, operation.finishedAt)} · ${timeAgo(operation.startedAt ?? operation.createdAt)}` : timeAgo(operation.createdAt),
          };
        })
      : []),
    ...(events.state === "ready"
      ? events.data.items.map((event): Entry => ({ key: `ev:${event.id}`, at: event.createdAt, kind: "event", tone: "", text: event.summary, meta: timeAgo(event.createdAt) }))
      : []),
  ].sort((left, right) => Date.parse(right.at) - Date.parse(left.at));

  const shown = entries.filter((entry) => filter === "all" || (filter === "failed" ? entry.tone === "danger" : entry.kind === filter));
  let lastDay = "";

  return (
    <>
      <PageHeader title="Activity" description="Everything InstaticKit did and everyone changed, newest first." />
      <div className="filters" role="group" aria-label="Filter activity">
        {FILTERS.map(([id, label]) => (
          <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)}>
            {label}
          </button>
        ))}
      </div>
      {operations.state === "error" && <FormError message={operations.error.message} />}
      {events.state === "error" && <FormError message={events.error.message} />}
      {operations.state === "ready" && events.state === "ready" && shown.length === 0 ? (
        <EmptyState title={filter === "failed" ? "No failures" : "Nothing yet"}>
          <p>{filter === "failed" ? "Nothing has failed recently." : "Creating, updating and deleting sites will appear here."}</p>
        </EmptyState>
      ) : (
        <section className="widget tint-peach">
          <ul className="feed">
            {shown.map((entry) => {
              const day = dayLabel(entry.at);
              const heading = day !== lastDay ? day : null;
              lastDay = day;
              return [
                heading && (
                  <li key={`day:${day}`} className="day-heading" style={{ display: "block" }}>
                    {heading}
                  </li>
                ),
                <li key={entry.key}>
                  <span className={`feed-icon ${entry.tone ? `feed-icon-${entry.tone}` : ""}`} aria-hidden="true">
                    {entry.tone === "busy" ? <span className="spinner" /> : entry.tone === "danger" ? "!" : entry.tone === "ok" ? <CheckIcon /> : "•"}
                  </span>
                  <div style={{ minWidth: 0 }}>{entry.text}</div>
                  <span>{entry.meta}</span>
                </li>,
              ];
            })}
          </ul>
        </section>
      )}
    </>
  );
}
