import {
  commandPayloadSchemas,
  commandResultSchemas,
  isCommandType,
  type ClaimedCommand,
  type CommandResultRequest,
} from "@instatickit/agent-protocol";
import { createRedactor } from "@instatickit/security";
import { DockerApiError, DockerUnavailableError, type DockerApi } from "./docker";
import { edgeTlsAddress, type EdgeController } from "./edge";
import { listManagedResources, runPreflight, type InspectOptions } from "./inspect";
import {
  SecretMissingError,
  ensureContainer,
  ensureNetwork,
  ensureVolumes,
  hostPlatform,
  probeInstance,
  pullImage,
  removeInstance,
  restartInstance,
  stopInstance,
  type ProbeFetch,
} from "./instance";
import type { CommandJournal } from "./journal";
import { PolicyViolation } from "./policy";
import { BackupError, backupInstance, removeBackup, restoreInstance } from "./backup";
import { ensureDatabase } from "./database";
import { checkCertificate, type CertificateCheck } from "./certificate";
import { resolveHostnames, type ResolveHost } from "./dns";

export type ExecutorDeps = {
  docker: DockerApi;
  journal: CommandJournal;
  edge: EdgeController;
  inspect?: InspectOptions;
  /** Host operator's choice, never InstaticKit's: whether site volumes may be destroyed. */
  allowDataDeletion?: boolean;
  probeFetch?: ProbeFetch;
  /** Replaces the real TLS check in tests. */
  certificateCheck?: CertificateCheck;
  /** Replaces public DNS in tests. */
  resolveHost?: ResolveHost;
  probeIntervalMs?: number;
};

class CommandTimeout extends Error {}

/** What the agent reports about itself: the inspect options plus the operator's deletion setting. */
export function factsOptions(deps: Pick<ExecutorDeps, "inspect" | "allowDataDeletion"> & { edge?: EdgeController }): InspectOptions {
  const instaticKitHostname = deps.edge?.settings.staticRoute?.hostname;
  return { ...deps.inspect, allowDataDeletion: deps.allowDataDeletion ?? false, ...(instaticKitHostname ? { instaticKitHostname } : {}) };
}

/**
 * Runs one command and always returns an answer for InstaticKit; it never throws.
 * Unknown command types and unexpected payload fields are refused outright, so
 * nothing outside the agent's closed command set can be executed.
 */
export async function executeCommand(command: ClaimedCommand, deps: ExecutorDeps): Promise<CommandResultRequest> {
  const redactor = createRedactor(Object.values(command.secrets).filter((value): value is string => Boolean(value)));
  const failed = (code: string, message: string, retryable: boolean): CommandResultRequest => ({
    commandId: command.id,
    attempt: command.attempt,
    status: "failed",
    error: { code, message: redactor.string(message).slice(0, 2000), retryable },
  });

  const previous = deps.journal.get(command.id);
  if (previous.found) {
    return { commandId: command.id, attempt: command.attempt, status: "succeeded", result: previous.result };
  }

  if (!isCommandType(command.type)) {
    return failed("UNSUPPORTED_COMMAND", `This agent does not support "${command.type}" commands`, false);
  }
  const type = command.type;
  const parsed = commandPayloadSchemas[type].safeParse(command.payload);
  if (!parsed.success) {
    return failed("INVALID_PAYLOAD", `The ${type} command's payload was rejected by the agent's policy`, false);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new CommandTimeout()), command.timeoutMs);
  const signal = controller.signal;
  const { docker, edge } = deps;

  try {
    let result: unknown;
    switch (type) {
      case "preflight":
        result = await runPreflight(docker, commandPayloadSchemas.preflight.parse(parsed.data), factsOptions(deps), signal);
        break;
      case "list_managed_resources":
        result = await listManagedResources(docker, signal);
        break;
      case "ensure_edge_proxy": {
        const payload = commandPayloadSchemas.ensure_edge_proxy.parse(parsed.data);
        result = await edge.ensure(payload.tls, (await hostPlatform(docker, signal)).platform, signal);
        break;
      }
      case "pull_image":
        result = await pullImage(docker, commandPayloadSchemas.pull_image.parse(parsed.data), signal);
        break;
      case "ensure_instance_network":
        result = await ensureNetwork(docker, commandPayloadSchemas.ensure_instance_network.parse(parsed.data), signal);
        break;
      case "ensure_instance_volumes":
        result = await ensureVolumes(docker, commandPayloadSchemas.ensure_instance_volumes.parse(parsed.data), signal);
        break;
      case "ensure_instance_container":
        result = await ensureContainer(
          docker,
          commandPayloadSchemas.ensure_instance_container.parse(parsed.data),
          command.secrets,
          signal,
          { readyIntervalMs: deps.probeIntervalMs },
        );
        break;
      case "ensure_instance_database":
        result = await ensureDatabase(
          docker,
          commandPayloadSchemas.ensure_instance_database.parse(parsed.data),
          command.secrets,
          { readyIntervalMs: deps.probeIntervalMs },
          signal,
        );
        break;
      case "set_instance_route": {
        const payload = commandPayloadSchemas.set_instance_route.parse(parsed.data);
        let gateToken: string | null = null;
        if (payload.gate) {
          gateToken = command.secrets[payload.gate.secret] ?? null;
          if (!gateToken) throw new SecretMissingError(`${payload.gate.secret} was not delivered with the command`);
        }
        await edge.setRoute(payload.instanceId, { hostname: payload.hostname, aliases: payload.aliases, port: payload.port, gateToken }, signal);
        result = { hostname: payload.hostname, aliases: payload.aliases, gated: gateToken !== null };
        break;
      }
      case "probe_instance":
        result = await probeInstance(
          docker,
          commandPayloadSchemas.probe_instance.parse(parsed.data),
          { probeAddress: edge.settings.probeAddress, probeFetch: deps.probeFetch, intervalMs: deps.probeIntervalMs },
          signal,
        );
        break;
      case "restart_instance":
        result = await restartInstance(
          docker,
          commandPayloadSchemas.restart_instance.parse(parsed.data).instanceId,
          signal,
          { readyIntervalMs: deps.probeIntervalMs },
        );
        break;
      case "stop_instance":
        result = await stopInstance(docker, commandPayloadSchemas.stop_instance.parse(parsed.data).instanceId, signal);
        break;
      case "remove_instance":
        result = await removeInstance(
          docker,
          commandPayloadSchemas.remove_instance.parse(parsed.data),
          { allowDataDeletion: deps.allowDataDeletion ?? false, removeRoute: (instanceId) => edge.removeRoute(instanceId, signal) },
          signal,
        );
        break;
      case "backup_instance":
        result = await backupInstance(docker, commandPayloadSchemas.backup_instance.parse(parsed.data), signal);
        break;
      case "restore_instance":
        result = await restoreInstance(docker, commandPayloadSchemas.restore_instance.parse(parsed.data), signal);
        break;
      case "remove_backup":
        result = await removeBackup(docker, commandPayloadSchemas.remove_backup.parse(parsed.data), signal);
        break;
      case "resolve_hostnames":
        result = await resolveHostnames(commandPayloadSchemas.resolve_hostnames.parse(parsed.data).hostnames, deps.resolveHost);
        break;
      case "set_instatickit_aliases":
        result = await edge.setStudioAliases(commandPayloadSchemas.set_instatickit_aliases.parse(parsed.data).aliases, signal);
        break;
      case "check_certificate": {
        const payload = commandPayloadSchemas.check_certificate.parse(parsed.data);
        result = await (deps.certificateCheck ?? checkCertificate)(edgeTlsAddress(edge.settings), payload.hostname, signal);
        break;
      }
    }
    // Validate our own output too: a malformed answer is a bug worth catching here.
    const checked = commandResultSchemas[type].parse(result);
    await deps.journal.record(command.id, checked);
    return { commandId: command.id, attempt: command.attempt, status: "succeeded", result: checked };
  } catch (error) {
    if (error instanceof CommandTimeout || signal.reason instanceof CommandTimeout) {
      return failed("COMMAND_TIMEOUT", `The ${type} command did not finish in ${command.timeoutMs} ms`, true);
    }
    if (error instanceof PolicyViolation) return failed("POLICY_VIOLATION", error.message, false);
    if (error instanceof BackupError) return failed(error.code, error.message, error.retryable);
    if (error instanceof SecretMissingError) return failed("SECRET_MISSING", error.message, false);
    if (error instanceof DockerUnavailableError) return failed("DOCKER_UNAVAILABLE", error.message, true);
    if (error instanceof DockerApiError) {
      return failed("DOCKER_API_ERROR", `Docker returned ${error.status}: ${error.message}`, error.status >= 500);
    }
    return failed("AGENT_ERROR", error instanceof Error ? error.message : String(error), true);
  } finally {
    clearTimeout(timer);
  }
}
