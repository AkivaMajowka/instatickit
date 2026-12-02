const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
  ["second", 1],
];

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return "never";
  const seconds = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size || unit === "second") return relative.format(Math.round(seconds / size), unit);
  }
  return "";
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "unknown";
  const gib = bytes / 1024 ** 3;
  return gib >= 1 ? `${gib.toFixed(1)} GiB` : `${(bytes / 1024 ** 2).toFixed(0)} MiB`;
}

export function duration(startIso: string | null, endIso: string | null): string {
  if (!startIso) return "";
  const ms = (endIso ? new Date(endIso).getTime() : Date.now()) - new Date(startIso).getTime();
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export const OPERATION_LABELS: Record<string, string> = {
  "instance.provision": "Create site",
  "instance.redeploy": "Update",
  "instance.restart": "Restart",
  "instance.stop": "Stop",
  "instance.release_gate": "Open to visitors",
  "instance.delete": "Delete site",
  "instance.backup": "Back up",
  "instance.restore": "Restore",
  "instance.delete_backup": "Delete backup",
  "instance.add_domain": "Add domain",
  "instance.remove_domain": "Remove domain",
  "instance.apply_primary_domain": "Change primary address",
  "instance.check_certificate": "Check certificate",
  "railway.provision": "Create site",
  "railway.redeploy": "Update",
  "railway.restart": "Restart",
  "railway.stop": "Stop",
  "railway.delete": "Delete site",
  "railway.confirm_setup": "Confirm setup",
  "railway.adopt": "Bring in site",
  "render.adopt": "Bring in site",
  "railway.backup": "Back up",
  "railway.restore_backup": "Restore backup",
  "railway.add_domain": "Add domain",
  "railway.remove_domain": "Remove domain",
  "railway.apply_primary_domain": "Change primary address",
  "render.provision": "Create site",
  "render.redeploy": "Update",
  "render.restart": "Restart",
  "render.stop": "Stop",
  "render.delete": "Delete site",
  "render.confirm_setup": "Confirm setup",
  "render.restore_snapshot": "Restore snapshot",
  "render.add_domain": "Add domain",
  "render.remove_domain": "Remove domain",
  "render.apply_primary_domain": "Change primary address",
  "host.preflight": "Host check",
  "instatickit.add_domain": "Add InstaticKit domain",
  "instatickit.remove_domain": "Remove InstaticKit domain",
  // Recorded before the rename to InstaticKit.
  "studio.add_domain": "Add InstaticKit domain",
  "studio.remove_domain": "Remove InstaticKit domain",
};

export const operationLabel = (type: string) => OPERATION_LABELS[type] ?? type;

/** Human labels for statuses shown in badges. */
export const STATUS_LABELS: Record<string, string> = {
  awaiting_setup: "Awaiting setup",
  needs_attention: "Needs attention",
  pending_enrollment: "Waiting for agent",
  pending_dns: "Waiting for DNS",
  drifted: "Changed outside InstaticKit",
  activating: "Adding",
};

export const statusLabel = (status: string) => {
  const label = STATUS_LABELS[status] ?? status.replace(/_/g, " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
};

const SETTLED = new Set(["succeeded", "failed", "cancelled", "needs_attention"]);
export const isSettled = (status: string) => SETTLED.has(status);

const PROVIDER_NAMES: Record<string, string> = { docker: "Docker", railway: "Railway", render: "Render" };
export const providerName = (providerId: string) => PROVIDER_NAMES[providerId] ?? providerId;

/** "1 site", "3 sites". */
export function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}
