import type { HostDto, ProjectDto, ProviderConnectionDto } from "@instatickit/shared";
import { isBehind } from "./releases";

export type AttentionLevel = "danger" | "warn" | "info";
export type AttentionItem = { key: string; level: AttentionLevel; title: string; detail: string; to: string; action: string };

const BACKUP_STALE_MS = 7 * 24 * 60 * 60_000;

/**
 * Everything in the workspace that needs a person, most urgent first. The
 * dashboard's main job (feasibility doc §26): one list, each item saying what
 * is wrong and linking to where it is fixed.
 */
export function attentionItems(projects: ProjectDto[], hosts: HostDto[], connections: ProviderConnectionDto[], latest: string | null): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const project of projects) {
    const instance = project.instance;
    if (!instance) continue;
    const to = `/projects/${project.id}`;
    if (instance.drift.state === "drifted") {
      items.push({ key: `drift:${project.id}`, level: "danger", title: `${project.name} was changed outside InstaticKit`, detail: instance.drift.problems[0]?.message ?? instance.drift.detail ?? "", to, action: "Review" });
    } else if (instance.status === "failed") {
      items.push({ key: `failed:${project.id}`, level: "danger", title: `${project.name} failed`, detail: "Its last change didn't complete. See what happened and retry.", to, action: "Open" });
    } else if (instance.status === "degraded" || (instance.health === "unhealthy" && instance.status === "running")) {
      items.push({ key: `health:${project.id}`, level: "danger", title: `${project.name} isn't responding`, detail: "Its health check is failing.", to, action: "Open" });
    }
    if (instance.status === "awaiting_setup" && instance.setupState === "gated") {
      items.push({
        key: `setup:${project.id}`,
        level: instance.providerId === "docker" ? "warn" : "danger",
        title: `Finish setting up ${project.name}`,
        detail: instance.providerId === "docker" ? "It stays private until Instatic's setup is done." : "Until setup is done, whoever opens it first becomes its owner.",
        to,
        action: "Finish setup",
      });
    }
    if (instance.domainsNeedingAttention > 0) {
      items.push({
        key: `domains:${project.id}`,
        level: "warn",
        title: `${instance.domainsNeedingAttention} domain${instance.domainsNeedingAttention === 1 ? "" : "s"} of ${project.name} not live`,
        detail: "Waiting for DNS, or the last attempt failed.",
        to: `${to}?tab=domains`,
        action: "Check",
      });
    }
    if (instance.providerId === "docker" && instance.status === "running" && instance.imageDigest) {
      const last = instance.lastBackupAt ? Date.parse(instance.lastBackupAt) : null;
      if (last === null || Date.now() - last > BACKUP_STALE_MS) {
        items.push({ key: `backup:${project.id}`, level: "info", title: `${project.name} ${last === null ? "has never been backed up" : "hasn't been backed up this week"}`, detail: "Backups protect against mistakes and bad updates.", to: `${to}?tab=backups`, action: "Back up" });
      }
    }
    if (isBehind(instance.instaticVersion, latest) && !["provisioning", "updating", "deleting"].includes(instance.status)) {
      items.push({ key: `update:${project.id}`, level: "info", title: `${project.name} can update to Instatic ${latest}`, detail: `It runs ${instance.instaticVersion}.`, to: `${to}?tab=settings`, action: "Update" });
    }
  }
  for (const host of hosts) {
    if (host.status === "revoked") continue;
    if (host.status === "pending_enrollment") {
      items.push({ key: `host:${host.id}`, level: "warn", title: `${host.name} is waiting for its agent`, detail: "Run the enrollment command on the server.", to: "/hosting", action: "Open" });
    } else if (host.status === "offline" || !host.connected) {
      items.push({ key: `host:${host.id}`, level: "danger", title: `${host.name} is offline`, detail: "Its agent hasn't been heard from. Sites on it can't be managed.", to: "/hosting", action: "Open" });
    }
  }
  for (const connection of connections) {
    if (connection.status === "invalid") {
      items.push({ key: `conn:${connection.id}`, level: "danger", title: `${connection.displayName} rejected its key`, detail: connection.lastError ?? "Replace the key to manage its sites again.", to: "/hosting", action: "Replace key" });
    }
  }
  const order: Record<AttentionLevel, number> = { danger: 0, warn: 1, info: 2 };
  return items.sort((left, right) => order[left.level] - order[right.level]);
}
