import { describe, expect, test } from "bun:test";
import type { ClaimedCommand } from "@instatickit/agent-protocol";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "@instatickit/security";
import { runAgentLoop } from "../src/agent";
import { normalizeArchitecture } from "../src/docker";
import type { InstaticKitClient } from "../src/instatickit-client";
import { executeCommand } from "../src/executor";
import { normalizeInstaticKitUrl } from "../src/instatickit-url";
import { runPreflight } from "../src/inspect";
import { CommandJournal } from "../src/journal";
import { assertAllowedImage, assertManaged, instanceResourceNames, managedLabels } from "../src/policy";
import { loadState, saveState } from "../src/state";
import { FakeDocker } from "./fake-docker";
import { deps } from "./helpers";

const IMAGE = "ghcr.io/corebunch/instatic:0.0.21";
const INSTANCE = "0b6f8f9e-3c1a-4d2b-9e8f-7a6b5c4d3e2f";

function command(type: string, payload: Record<string, unknown> = {}, overrides: Partial<ClaimedCommand> = {}): ClaimedCommand {
  return { id: crypto.randomUUID(), attempt: 1, type, payload, timeoutMs: 5000, secrets: {}, ...overrides };
}

const statusOf = (checks: { key: string; status: string }[], key: string) => checks.find((check) => check.key === key)?.status;

describe("preflight", () => {
  test("an amd64 host with a supported image passes", async () => {
    const report = await runPreflight(new FakeDocker(), { imageRef: IMAGE });
    expect(report.ok).toBe(true);
    expect(report.facts.architecture).toBe("amd64");
    expect(report.imagePlatforms).toEqual(["linux/amd64"]);
    expect(statusOf(report.checks, "image_platform")).toBe("pass");
  });

  test("an arm64 host is blocked from an amd64-only image, with the reason", async () => {
    const docker = new FakeDocker();
    docker.arch = "arm64";
    const report = await runPreflight(docker, { imageRef: IMAGE });
    expect(report.ok).toBe(false);
    const check = report.checks.find((item) => item.key === "image_platform")!;
    expect(check.status).toBe("fail");
    expect(check.message).toContain("linux/amd64");
    expect(check.message).toContain("linux/arm64");
    expect(check.message).toContain("emulation");
  });

  test("an unreadable manifest fails rather than passes", async () => {
    const report = await runPreflight(new FakeDocker(), { imageRef: "ghcr.io/corebunch/instatic:9.9.9" });
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.key === "image_platform")?.message).toContain("must be able to pull");
  });

  test("an old Docker Engine fails", async () => {
    const docker = new FakeDocker();
    docker.apiVersion = "1.40";
    const report = await runPreflight(docker, {});
    expect(report.ok).toBe(false);
    expect(statusOf(report.checks, "docker_api")).toBe("fail");
  });

  test("Windows containers fail", async () => {
    const docker = new FakeDocker();
    docker.os = "windows";
    expect((await runPreflight(docker, {})).ok).toBe(false);
  });

  test("without an image, the platform check is skipped", async () => {
    const report = await runPreflight(new FakeDocker(), {});
    expect(report.imagePlatforms).toBeNull();
    expect(statusOf(report.checks, "image_platform")).toBeUndefined();
  });

  test("unknown free space and occupied edge ports warn without failing", async () => {
    const docker = new FakeDocker();
    docker.addExternalContainer("nginx", { publicPorts: [443] });
    const report = await runPreflight(docker, {});
    expect(report.ok).toBe(true);
    expect(statusOf(report.checks, "disk_space")).toBe("warn");
    expect(report.checks.find((check) => check.key === "edge_ports")?.message).toContain("nginx");
  });

  test.each([
    ["x86_64", "amd64"],
    ["aarch64", "arm64"],
    ["arm64", "arm64"],
    ["armv7l", "arm"],
  ])("normalizes architecture %s to %s", (raw, expected) => expect(normalizeArchitecture(raw)).toBe(expected));
});

describe("command execution", () => {
  test("lists only resources InstaticKit manages", async () => {
    const docker = new FakeDocker();
    docker.addExternalContainer("instatickit-x-app", { labels: managedLabels(INSTANCE, "app") });
    docker.addExternalContainer("someone-elses", { labels: { other: "x" } });
    docker.addExternalVolume("instatickit-x-data", managedLabels(INSTANCE, "data"));
    docker.addExternalVolume("postgres_data");

    const result = await executeCommand(command("list_managed_resources"), deps(docker));
    expect(result.status).toBe("succeeded");
    const resources = (result as { result: { resources: { name: string; instanceId: string | null }[] } }).result.resources;
    expect(resources.map((resource) => resource.name).sort()).toEqual(["instatickit-x-app", "instatickit-x-data"]);
    expect(resources.every((resource) => resource.instanceId === INSTANCE)).toBe(true);
  });

  test("refuses unknown command types", async () => {
    const result = await executeCommand(command("run_shell", { cmd: "rm -rf /" }), deps(new FakeDocker()));
    expect(result).toMatchObject({ status: "failed", error: { code: "UNSUPPORTED_COMMAND", retryable: false } });
  });

  test("refuses payloads with fields outside the schema", async () => {
    const docker = new FakeDocker();
    const result = await executeCommand(command("preflight", { binds: ["/:/host"] }), deps(docker));
    expect(result).toMatchObject({ status: "failed", error: { code: "INVALID_PAYLOAD" } });
    expect(docker.calls).toEqual([]);
  });

  test("refuses images other than pinned Instatic", async () => {
    const docker = new FakeDocker();
    const result = await executeCommand(command("preflight", { imageRef: "docker.io/library/alpine:3.22" }), deps(docker));
    expect(result).toMatchObject({ status: "failed", error: { code: "INVALID_PAYLOAD" } });
    expect(docker.calls).toEqual([]);
  });

  test("an unreachable Docker is reported as retryable", async () => {
    const docker = new FakeDocker();
    docker.available = false;
    const result = await executeCommand(command("preflight"), deps(docker));
    expect(result).toMatchObject({ status: "failed", error: { code: "DOCKER_UNAVAILABLE", retryable: true } });
  });

  test("a command that overruns its budget is abandoned", async () => {
    const docker = new FakeDocker();
    docker.delayMs = 1000;
    const result = await executeCommand(command("preflight", {}, { timeoutMs: 50 }), deps(docker));
    expect(result).toMatchObject({ status: "failed", error: { code: "COMMAND_TIMEOUT", retryable: true } });
  });

  test("a redelivered command replays its stored result instead of running again", async () => {
    const docker = new FakeDocker();
    const journal = CommandJournal.inMemory();
    const first = command("preflight");
    const original = await executeCommand(first, deps(docker, { journal }));
    const callsAfterFirst = docker.calls.length;

    const replay = await executeCommand({ ...first, attempt: 2 }, deps(docker, { journal }));
    expect(docker.calls.length).toBe(callsAfterFirst);
    expect(replay).toMatchObject({ status: "succeeded", attempt: 2 });
    expect((replay as { result: unknown }).result).toEqual((original as { result: unknown }).result);
  });

  test("failures are not journaled, so a retry runs again", async () => {
    const docker = new FakeDocker();
    docker.available = false;
    const journal = CommandJournal.inMemory();
    const cmd = command("preflight");
    await executeCommand(cmd, deps(docker, { journal }));
    docker.available = true;
    expect(await executeCommand({ ...cmd, attempt: 2 }, deps(docker, { journal }))).toMatchObject({ status: "succeeded" });
  });

  test("the journal survives a restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "instatickit-agent-"));
    const cmd = command("preflight");
    await executeCommand(cmd, deps(new FakeDocker(), { journal: await CommandJournal.open(dir) }));

    const docker = new FakeDocker();
    const result = await executeCommand({ ...cmd, attempt: 2 }, deps(docker, { journal: await CommandJournal.open(dir) }));
    expect(result.status).toBe("succeeded");
    expect(docker.calls).toEqual([]);
  });
});

describe("agent loop", () => {
  test("keeps taking commands when Docker is down, so InstaticKit hears why", async () => {
    const docker = new FakeDocker();
    docker.available = false;
    const submitted: unknown[] = [];
    const queue = [command("preflight")];
    const controller = new AbortController();
    const client = {
      heartbeat: async () => {},
      claim: async () => queue.shift() ?? null,
      submitResult: async (result: unknown) => {
        submitted.push(result);
        controller.abort();
        return true;
      },
    } as unknown as InstaticKitClient;

    await runAgentLoop({ client, executor: deps(docker), log: createLogger(() => {}), signal: controller.signal, maxBackoffMs: 10 });
    expect(submitted).toEqual([expect.objectContaining({ status: "failed", error: expect.objectContaining({ code: "DOCKER_UNAVAILABLE" }) })]);
  });
});

describe("policy", () => {
  test.each([IMAGE, `ghcr.io/corebunch/instatic@sha256:${"0".repeat(64)}`])("allows %s", (ref) => {
    expect(assertAllowedImage(ref)).toBe(ref);
  });

  test.each(["ghcr.io/corebunch/instatic:latest", "alpine:3.22", "ghcr.io/corebunch/instatic:0.0.21;rm"])("refuses %s", (ref) => {
    expect(() => assertAllowedImage(ref)).toThrow("only pinned");
  });

  test("names are derived from the instance ID, never supplied", () => {
    expect(instanceResourceNames(INSTANCE)).toMatchObject({ container: `instatickit-${INSTANCE}-app`, network: `instatickit-${INSTANCE}-net` });
    expect(instanceResourceNames(INSTANCE).volume("data")).toBe(`instatickit-${INSTANCE}-data`);
    expect(() => instanceResourceNames("../../etc")).toThrow("UUIDs");
    expect(() => instanceResourceNames(INSTANCE).volume("data;rm")).toThrow("Invalid storage role");
  });

  test("refuses to act on resources it did not create", () => {
    expect(() => assertManaged("volume", "postgres_data", {})).toThrow("not created by InstaticKit");
    expect(() => assertManaged("volume", "instatickit-x-data", managedLabels(INSTANCE, "data"))).not.toThrow();
  });
});

describe("InstaticKit URL", () => {
  test.each([
    ["https://instatickit.example.com", "https://instatickit.example.com"],
    ["https://instatickit.example.com/", "https://instatickit.example.com"],
    ["http://localhost:8080", "http://localhost:8080"],
    ["http://127.0.0.1:8080", "http://127.0.0.1:8080"],
    ["http://app:8080", "http://app:8080"],
  ])("accepts %s", (raw, expected) => expect(normalizeInstaticKitUrl(raw)).toBe(expected));

  test.each([
    ["http://instatickit.example.com", "https"],
    ["http://203.0.113.5:8080", "https"],
    ["https://user:pw@instatickit.example.com", "credentials"],
    ["https://instatickit.example.com/api", "without a path"],
    ["ftp://instatickit.example.com", "http(s)"],
  ])("rejects %s", (raw, message) => expect(() => normalizeInstaticKitUrl(raw)).toThrow(message));
});

test("the state file holding the private key is readable by the agent only", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "instatickit-agent-")), "state");
  await saveState(dir, {
    version: 1,
    hostId: INSTANCE,
    instaticKitUrl: "https://instatickit.example.com",
    publicKey: "pub",
    privateKeyPem: "-----BEGIN PRIVATE KEY-----",
  });
  expect((await stat(join(dir, "agent.json"))).mode & 0o777).toBe(0o600);
  expect((await stat(dir)).mode & 0o777).toBe(0o700);
  expect((await loadState(dir))?.hostId).toBe(INSTANCE);
});
