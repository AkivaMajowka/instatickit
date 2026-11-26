import { MANAGED_LABELS, instaticImageRefSchema } from "@instatickit/agent-protocol";

/**
 * Rules the agent enforces regardless of what InstaticKit asks for. They are the
 * security boundary: even a fully compromised InstaticKit can only make the agent
 * run pinned Instatic images, under names and labels the agent chooses, and
 * never touch resources it did not create.
 */
export class PolicyViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyViolation";
  }
}

export function assertAllowedImage(imageRef: string): string {
  if (!instaticImageRefSchema.safeParse(imageRef).success) {
    throw new PolicyViolation(`Refusing image "${imageRef}": only pinned ghcr.io/corebunch/instatic images are allowed`);
  }
  return imageRef;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Docker resource names are derived here from the instance ID, never taken from a command. */
export function instanceResourceNames(instanceId: string) {
  if (!UUID.test(instanceId)) throw new PolicyViolation("Instance IDs must be lowercase UUIDs");
  const base = `instatickit-${instanceId}`;
  return {
    container: `${base}-app`,
    /** A Postgres site's database container. */
    database: `${base}-db`,
    network: `${base}-net`,
    volume: (role: string) => {
      if (!/^[a-z]+$/.test(role)) throw new PolicyViolation(`Invalid storage role "${role}"`);
      return `${base}-${role}`;
    },
  };
}

export const MANAGED_FILTER = `${MANAGED_LABELS.managed}=true`;

export function managedLabels(instanceId: string, role: string): Record<string, string> {
  instanceResourceNames(instanceId);
  return {
    [MANAGED_LABELS.managed]: "true",
    [MANAGED_LABELS.instance]: instanceId,
    [MANAGED_LABELS.role]: role,
  };
}

export function isManaged(labels: Record<string, string> | null | undefined): boolean {
  return labels?.[MANAGED_LABELS.managed] === "true";
}

/** Call before acting on any existing Docker resource. */
export function assertManaged(kind: string, name: string, labels: Record<string, string> | null | undefined): void {
  if (!isManaged(labels)) {
    throw new PolicyViolation(`Refusing to act on ${kind} "${name}": it was not created by InstaticKit`);
  }
}
