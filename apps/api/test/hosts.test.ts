import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { AGENT_HEADERS, AGENT_PATHS, generateAgentKeyPair, signAgentRequest, type HostFacts } from "@instatickit/agent-protocol";
import { activityEvents, hosts, operations } from "@instatickit/db";
import { dispatchAgentCommand, waitForAgentCommand } from "@instatickit/hosts";
import type { CreateHostResponse, HostDto, ListResponse, MeResponse, Role } from "@instatickit/shared";
import { eq } from "drizzle-orm";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InstaticKitClient, InstaticKitError, enrollAgent, localEnrollAgent } from "../../agent/src/instatickit-client";
import { ORIGIN, OWNER, db, makeApp, resetSchema, seedMember, truncateAll, type TestClient } from "./harness";

beforeAll(resetSchema);
beforeEach(truncateAll);

const facts: HostFacts = {
  agentVersion: "0.1.0",
  dockerVersion: "29.5.2",
  dockerApiVersion: "1.54",
  os: "Ubuntu 24.04",
  architecture: "amd64",
  availableDiskBytes: null,
};

async function setup() {
  const harness = makeApp();
  const owner = harness.client();
  const me = (await (await owner.post("/api/v1/setup", OWNER)).json()) as MeResponse;
  const fetchViaApp = (url: string, init: RequestInit) => Promise.resolve(harness.app.request(url, init));
  return { ...harness, owner, workspaceId: me.workspace.id, fetchViaApp };
}

async function addHost(owner: TestClient, name = "vps-1") {
  const response = await owner.post("/api/v1/hosts", { name });
  expect(response.status).toBe(201);
  return (await response.json()) as CreateHostResponse;
}

async function enrolled(ctx: Awaited<ReturnType<typeof setup>>) {
  const { host, enrollment } = await addHost(ctx.owner);
  const keys = generateAgentKeyPair();
  await enrollAgent({ fetch: ctx.fetchViaApp, baseUrl: ORIGIN, token: enrollment.token, keys, facts });
  const client = new InstaticKitClient({ baseUrl: ORIGIN, hostId: host.id, privateKeyPem: keys.privateKeyPem, fetch: ctx.fetchViaApp });
  return { hostId: host.id, keys, client };
}

describe("host management", () => {
  test("adding a host returns a one-time enrollment token that is never shown again", async () => {
    const { owner, logs } = await setup();
    const { host, enrollment } = await addHost(owner);
    expect(host.status).toBe("pending_enrollment");
    expect(enrollment.token).toStartWith("ike_");
    expect(enrollment.instaticKitUrl).toBe(ORIGIN);

    const listed = await (await owner.get("/api/v1/hosts")).text();
    expect(listed).toContain(host.id);
    expect(listed).not.toContain(enrollment.token);
    expect(logs.join("\n")).not.toContain(enrollment.token);
  });

  test.each<[Role, number, number]>([
    ["admin", 200, 201],
    ["developer", 200, 403],
    ["viewer", 200, 403],
  ])("%s: list %d, add %d", async (role, listStatus, addStatus) => {
    const { client, workspaceId } = await setup();
    const { user, password } = await seedMember(workspaceId, role, `${role}@example.com`);
    const member = client();
    await member.post("/api/v1/auth/login", { email: user.email, password });
    expect((await member.get("/api/v1/hosts")).status).toBe(listStatus);
    expect((await member.post("/api/v1/hosts", { name: "x" })).status).toBe(addStatus);
  });

  test("checking a host that is not enrolled is refused", async () => {
    const { owner } = await setup();
    const { host } = await addHost(owner);
    expect((await owner.post(`/api/v1/hosts/${host.id}/test`)).status).toBe(409);
  });

  test("checking an enrolled host queues a preflight operation for it", async () => {
    const ctx = await setup();
    const { hostId } = await enrolled(ctx);
    const response = await ctx.owner.post(`/api/v1/hosts/${hostId}/test`, { instaticVersion: "v0.0.21" });
    expect(response.status).toBe(202);
    const { operationId } = (await response.json()) as { operationId: string };

    const [operation] = await db.select().from(operations).where(eq(operations.id, operationId));
    expect(operation).toMatchObject({ operationType: "host.preflight", hostId, status: "queued" });
    expect(operation?.inputJson).toEqual({ imageRef: "ghcr.io/corebunch/instatic:0.0.21" });
  });

  test("a floating Instatic version is rejected", async () => {
    const ctx = await setup();
    const { hostId } = await enrolled(ctx);
    const response = await ctx.owner.post(`/api/v1/hosts/${hostId}/test`, { instaticVersion: "latest" });
    expect(response.status).toBe(400);
  });

  test("a new token can be issued until the host is removed", async () => {
    const ctx = await setup();
    const { host } = await addHost(ctx.owner);
    expect((await ctx.owner.post(`/api/v1/hosts/${host.id}/enrollment-token`)).status).toBe(200);

    // An enrolled host gets one too: it's how a host is reconnected.
    const { hostId } = await enrolled(ctx);
    expect((await ctx.owner.post(`/api/v1/hosts/${hostId}/enrollment-token`)).status).toBe(200);
    await ctx.owner.post(`/api/v1/hosts/${hostId}/revoke`);
    expect((await ctx.owner.post(`/api/v1/hosts/${hostId}/enrollment-token`)).status).toBe(409);
  });

  test("reconnecting gives the host a new agent key; the old one stops working and the host stays the same", async () => {
    const ctx = await setup();
    const first = await enrolled(ctx);
    await first.client.heartbeat(facts);
    const { enrollment } = (await (await ctx.owner.post(`/api/v1/hosts/${first.hostId}/enrollment-token`)).json()) as {
      enrollment: { token: string };
    };
    const keys = generateAgentKeyPair();
    const again = await enrollAgent({ fetch: ctx.fetchViaApp, baseUrl: ORIGIN, token: enrollment.token, keys, facts });
    expect(again.hostId).toBe(first.hostId);

    const fresh = new InstaticKitClient({ baseUrl: ORIGIN, hostId: first.hostId, privateKeyPem: keys.privateKeyPem, fetch: ctx.fetchViaApp });
    await fresh.heartbeat(facts);
    await expect(first.client.heartbeat(facts)).rejects.toBeInstanceOf(InstaticKitError);
    const events = await db.select().from(activityEvents).where(eq(activityEvents.eventType, "host.reconnected"));
    expect(events).toHaveLength(1);
  });
});

describe("InstaticKit's own server connects by itself", () => {
  const SECRET = "a".repeat(64);
  const instaticKitFacts: HostFacts = { ...facts, instaticKitHostname: "studio.test" };

  async function local(ctx: { fetchViaApp: (url: string, init: RequestInit) => Promise<Response> }, localSecret = SECRET, hostFacts = instaticKitFacts) {
    const keys = generateAgentKeyPair();
    try {
      const enrolledHost = await localEnrollAgent({ fetch: ctx.fetchViaApp, baseUrl: ORIGIN, localSecret, keys, facts: hostFacts });
      return { status: 201, ...enrolledHost, keys };
    } catch (error) {
      if (error instanceof InstaticKitError) return { status: error.status, message: error.message, keys };
      throw error;
    }
  }

  async function withSecret(contents = `${SECRET}\n`) {
    const dir = await mkdtemp(join(tmpdir(), "instatickit-local-"));
    const file = join(dir, "secret");
    await writeFile(file, contents);
    const harness = makeApp({ localAgentSecretFile: file });
    const owner = harness.client();
    const fetchViaApp = (url: string, init: RequestInit) => Promise.resolve(harness.app.request(url, init));
    return { owner, fetchViaApp };
  }

  test("once the owner account exists, with the secret it shares with the app", async () => {
    const ctx = await withSecret();
    expect((await local(ctx)).status).toBe(409); // not set up yet: the agent keeps waiting
    await ctx.owner.post("/api/v1/setup", OWNER);

    const connected = await local(ctx);
    expect(connected.status).toBe(201);
    const listed = ((await (await ctx.owner.get("/api/v1/hosts")).json()) as ListResponse<HostDto>).items;
    expect(listed).toEqual([expect.objectContaining({ id: (connected as { hostId: string }).hostId, name: "InstaticKit's server", status: "online" })]);
  });

  test("a wrong secret, another server's agent, or an InstaticKit without the secret file is refused", async () => {
    const ctx = await withSecret();
    await ctx.owner.post("/api/v1/setup", OWNER);
    expect((await local(ctx, "b".repeat(64))).status).toBe(401);
    expect((await local(ctx, SECRET, { ...facts, instaticKitHostname: "other.example.com" })).status).toBe(401);
    expect((await local(ctx, SECRET, facts)).status).toBe(401);

    const plain = makeApp();
    await plain.client().post("/api/v1/setup", OWNER).catch(() => {});
    expect((await local({ fetchViaApp: (url, init) => Promise.resolve(plain.app.request(url, init)) })).status).toBe(404);
    expect(await db.select().from(hosts)).toHaveLength(0);
  });

  test("an agent that lost its data reconnects to the same server, keeping its sites", async () => {
    const ctx = await withSecret();
    await ctx.owner.post("/api/v1/setup", OWNER);
    const first = await local(ctx);
    const second = await local(ctx);
    expect(second.status).toBe(201);
    expect((second as { hostId: string }).hostId).toBe((first as { hostId: string }).hostId);
    expect(await db.select().from(hosts)).toHaveLength(1);
    const old = new InstaticKitClient({ baseUrl: ORIGIN, hostId: (first as { hostId: string }).hostId, privateKeyPem: first.keys.privateKeyPem, fetch: ctx.fetchViaApp });
    await expect(old.heartbeat(instaticKitFacts)).rejects.toBeInstanceOf(InstaticKitError);
  });
});

describe("agent channel", () => {
  test("enrollment records the agent's facts and an audit event", async () => {
    const ctx = await setup();
    const { hostId } = await enrolled(ctx);
    const list = (await (await ctx.owner.get("/api/v1/hosts")).json()) as ListResponse<HostDto>;
    expect(list.items[0]).toMatchObject({ id: hostId, status: "online", connected: true, architecture: "amd64", dockerVersion: "29.5.2" });
    const events = await db.select().from(activityEvents).where(eq(activityEvents.eventType, "host.enrolled"));
    expect(events).toHaveLength(1);
  });

  test("an enrollment token cannot be used twice", async () => {
    const ctx = await setup();
    const { enrollment } = await addHost(ctx.owner);
    const enroll = () => enrollAgent({ fetch: ctx.fetchViaApp, baseUrl: ORIGIN, token: enrollment.token, keys: generateAgentKeyPair(), facts });
    await enroll();
    await expect(enroll()).rejects.toMatchObject({ status: 401 });
  });

  test("enrollment requires proof the agent holds the key it registers", async () => {
    const ctx = await setup();
    const { enrollment } = await addHost(ctx.owner);
    const registered = generateAgentKeyPair();
    const other = generateAgentKeyPair();
    const body = JSON.stringify({ token: enrollment.token, facts });
    const headers = {
      "content-type": "application/json",
      ...signAgentRequest({ privateKeyPem: other.privateKeyPem, hostId: "enrolling", method: "POST", path: AGENT_PATHS.enroll, body }),
      [AGENT_HEADERS.publicKey]: registered.publicKey,
    };
    const response = await ctx.app.request(AGENT_PATHS.enroll, { method: "POST", headers, body });
    expect(response.status).toBe(401);
    expect(await db.select().from(hosts).where(eq(hosts.status, "online"))).toHaveLength(0);
  });

  test("unsigned requests and session cookies are refused", async () => {
    const ctx = await setup();
    await enrolled(ctx);
    // The owner's browser session must not be usable on the agent channel.
    const response = await ctx.owner.request("POST", AGENT_PATHS.claim, { waitMs: 0 });
    expect(response.status).toBe(401);
    expect((await ctx.app.request(AGENT_PATHS.heartbeat, { method: "POST", body: "{}" })).status).toBe(401);
  });

  test("heartbeats update the host's facts", async () => {
    const ctx = await setup();
    const { hostId, client } = await enrolled(ctx);
    await client.heartbeat({ ...facts, dockerVersion: "30.0.0" });
    const [host] = await db.select().from(hosts).where(eq(hosts.id, hostId));
    expect(host?.dockerVersion).toBe("30.0.0");
  });

  test("the host operator's data-deletion setting is reported, and unknown for older agents", async () => {
    const ctx = await setup();
    const { client } = await enrolled(ctx);
    const reported = async () => ((await (await ctx.owner.get("/api/v1/hosts")).json()) as ListResponse<HostDto>).items[0]?.allowDataDeletion;
    expect(await reported()).toBeNull();
    await client.heartbeat({ ...facts, allowDataDeletion: true });
    expect(await reported()).toBe(true);
    await client.heartbeat({ ...facts, allowDataDeletion: false });
    expect(await reported()).toBe(false);
  });

  test("a command round trip over HTTP", async () => {
    const ctx = await setup();
    const { hostId, client } = await enrolled(ctx);
    const [operation] = await db
      .insert(operations)
      .values({ workspaceId: ctx.workspaceId, providerId: "docker", operationType: "host.preflight", idempotencyKey: "k", hostId })
      .returning();
    const command = await dispatchAgentCommand(db, {
      workspaceId: ctx.workspaceId,
      hostId,
      operationId: operation!.id,
      stepKey: "s",
      type: "list_managed_resources",
      payload: {},
    });

    const claimed = await client.claim(0);
    expect(claimed).toMatchObject({ id: command.id, type: "list_managed_resources", attempt: 1 });
    expect(await client.claim(0)).toBeNull();

    // An answer for an attempt that no longer holds the claim is discarded.
    expect(await client.submitResult({ commandId: command.id, attempt: 7, status: "succeeded", result: { resources: [] } })).toBe(false);
    expect(await client.submitResult({ commandId: command.id, attempt: 1, status: "succeeded", result: { resources: [] } })).toBe(true);
    expect(await waitForAgentCommand(db, command.id)).toEqual({ status: "succeeded", result: { resources: [] } });
  });

  test("a host whose agent never connected can be removed, and its token stops working", async () => {
    const ctx = await setup();
    const { host, enrollment } = await addHost(ctx.owner);
    const response = await ctx.owner.post(`/api/v1/hosts/${host.id}/revoke`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: host.id, status: "revoked" });
    const attempt = enrollAgent({ fetch: ctx.fetchViaApp, baseUrl: ORIGIN, token: enrollment.token, keys: generateAgentKeyPair(), facts });
    await expect(attempt).rejects.toBeInstanceOf(InstaticKitError);
  });

  test("a revoked host's agent is locked out", async () => {
    const ctx = await setup();
    const { hostId, client } = await enrolled(ctx);
    expect((await ctx.owner.post(`/api/v1/hosts/${hostId}/revoke`)).status).toBe(200);
    const error = await client.claim(0).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InstaticKitError);
    expect((error as InstaticKitError).status).toBe(401);
  });

  test("a captured request cannot be replayed", async () => {
    const ctx = await setup();
    const { hostId, keys } = await enrolled(ctx);
    const body = JSON.stringify({ waitMs: 0 });
    const headers = {
      "content-type": "application/json",
      ...signAgentRequest({ privateKeyPem: keys.privateKeyPem, hostId, method: "POST", path: AGENT_PATHS.claim, body }),
    };
    expect((await ctx.app.request(AGENT_PATHS.claim, { method: "POST", headers, body })).status).toBe(200);
    expect((await ctx.app.request(AGENT_PATHS.claim, { method: "POST", headers, body })).status).toBe(401);
  });

  test("the query string is covered by the signature", async () => {
    const ctx = await setup();
    const { hostId, keys } = await enrolled(ctx);
    const body = JSON.stringify({ waitMs: 0 });
    const headers = {
      "content-type": "application/json",
      ...signAgentRequest({ privateKeyPem: keys.privateKeyPem, hostId, method: "POST", path: AGENT_PATHS.claim, body }),
    };
    const tampered = await ctx.app.request(`${AGENT_PATHS.claim}?injected=1`, { method: "POST", headers, body });
    expect(tampered.status).toBe(401);
  });

  test("a second concurrent claim from one host does not wait", async () => {
    const ctx = await setup();
    const { client } = await enrolled(ctx);
    const waiting = client.claim(1500);
    await Bun.sleep(100);
    const startedAt = Date.now();
    expect(await client.claim(1500)).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(700);
    expect(await waiting).toBeNull();
  });

  test("unknown agent paths are 404 and the authentication reason is not disclosed", async () => {
    const ctx = await setup();
    expect((await ctx.app.request("/agent/v1/nope", { method: "POST", body: "{}" })).status).toBe(404);
    const response = await ctx.app.request(AGENT_PATHS.claim, { method: "POST", body: "{}", headers: { [AGENT_HEADERS.host]: crypto.randomUUID() } });
    expect(await response.json()).toEqual({ error: { code: "UNAUTHENTICATED", message: "Agent authentication failed." } });
  });
});

test("a project cannot take InstaticKit's own hostname", async () => {
  // InstaticKit served at studio.sites.test, with sites under sites.test: slug "studio" would collide.
  const origin = "https://studio.sites.test";
  const harness = makeApp({ publicOrigin: origin });
  const fetchViaApp = (url: string, init: RequestInit) => Promise.resolve(harness.app.request(url, init));
  const owner = harness.client();
  const as = { origin };
  await owner.request("POST", "/api/v1/setup", OWNER, as);
  await owner.request("PATCH", "/api/v1/workspace", { baseDomain: "sites.test" }, as);
  const created = (await (await owner.request("POST", "/api/v1/hosts", { name: "vps" }, as)).json()) as CreateHostResponse;
  await enrollAgent({ fetch: fetchViaApp, baseUrl: origin, token: created.enrollment.token, keys: generateAgentKeyPair(), facts });

  const response = await owner.request("POST", "/api/v1/projects", { name: "Studio", hostId: created.host.id, instaticVersion: "0.0.21" }, as);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { fields: { slug: expect.stringContaining("InstaticKit's own address") } } });

  const fine = await owner.request("POST", "/api/v1/projects", { name: "Alpha", hostId: created.host.id, instaticVersion: "0.0.21" }, as);
  expect(fine.status).toBe(202);
});

