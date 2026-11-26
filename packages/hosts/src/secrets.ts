import type { AgentSecretName } from "@instatickit/agent-protocol";
import { instanceSecrets, instances, type Db } from "@instatickit/db";
import { encryptionContext, type SecretBox } from "@instatickit/security";
import { and, eq, inArray } from "drizzle-orm";
import type { SecretResolver } from "./commands";
import { HostError } from "./errors";

/**
 * Resolves a command's secret references at claim time. A secret is released
 * only for an instance placed on the claiming agent's own host, in the
 * command's workspace: one host's agent can never obtain another's keys.
 */
export function instanceSecretResolver(db: Db, box: SecretBox): SecretResolver {
  return async ({ hostId, workspaceId, payload, names }) => {
    const instanceId = payload.instanceId;
    if (typeof instanceId !== "string") {
      throw new HostError("INVALID_COMMAND", "Secrets can only be attached to commands for an instance.");
    }
    const [instance] = await db
      .select({ id: instances.id })
      .from(instances)
      .where(and(eq(instances.id, instanceId), eq(instances.workspaceId, workspaceId), eq(instances.hostId, hostId)));
    if (!instance) throw new HostError("INVALID_COMMAND", "The instance is not placed on this host.");

    const rows = await db
      .select()
      .from(instanceSecrets)
      .where(and(eq(instanceSecrets.instanceId, instanceId), inArray(instanceSecrets.secretName, names)));

    const resolved: Partial<Record<AgentSecretName, string>> = {};
    for (const name of names) {
      const row = rows.find((candidate) => candidate.secretName === name);
      if (!row) throw new HostError("INVALID_COMMAND", `The instance has no ${name}.`);
      resolved[name] = box.open(
        { value: row.encryptedValue, keyVersion: row.keyVersion },
        encryptionContext.instanceSecret(instanceId, name),
      );
    }
    return resolved;
  };
}
