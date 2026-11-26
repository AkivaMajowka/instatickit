/**
 * Live Render spike: one throwaway image-backed Starter web service with a 1 GB
 * disk, running Instatic with InstaticKit's render-v1 profile; setup through the
 * Render address, an upgrade, and a check that the data survived. Deletes only
 * the service it created, by ID. Prints no secrets. Results: feasibility doc §23.
 *
 *   KEY_FILE=<file holding a Render API key> bun scripts/spikes/render-live.ts
 *
 * Billed by Render for a few minutes (Starter instance and disk).
 */
import { buildInstaticDeployment, generateInstaticSecretKey, revealEnvironment } from "../../packages/instatic/src/index";

const key = (await Bun.file(process.env.KEY_FILE!).text()).trim();
async function render(path: string, init: { method?: string; body?: unknown } = {}) {
  const response = await fetch(`https://api.render.com/v1${path}`, {
    method: init.method ?? "GET",
    headers: { accept: "application/json", authorization: `Bearer ${key}`, ...(init.body !== undefined ? { "content-type": "application/json" } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await response.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {}
  if (!response.ok) throw new Error(`Render ${init.method ?? "GET"} ${path} → ${response.status}: ${JSON.stringify(body).slice(0, 400)}`);
  return body;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function http(url: string, init: RequestInit = {}) {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    return { status: response.status, body: await response.text() };
  } catch (error) {
    return { status: 0, body: String(error) };
  }
}

let serviceId: string | null = null;
try {
  const owners = (await render("/owners?limit=20")) as any[];
  const ownerId = owners[0].owner.id as string;
  const deployment = buildInstaticDeployment("render-v1", { version: "0.0.20", secretKey: generateInstaticSecretKey(), database: { type: "sqlite" } });
  const created = await render("/services", {
    method: "POST",
    body: {
      type: "web_service",
      name: `instatickit-spike-${Math.random().toString(36).slice(2, 8)}`,
      ownerId,
      autoDeploy: "no",
      image: { ownerId, imagePath: deployment.config.imageRef },
      envVars: Object.entries(revealEnvironment(deployment.env)).map(([k, value]) => ({ key: k, value })),
      serviceDetails: {
        runtime: "image",
        plan: "starter",
        region: "oregon",
        numInstances: 1,
        healthCheckPath: deployment.config.healthPath,
        disk: { name: "storage", mountPath: deployment.config.mounts[0]!.path, sizeGB: 1 },
      },
    },
  });
  serviceId = created.service.id as string;
  const url = created.service.serviceDetails.url as string;
  console.log(`created ${url}`);

  const deadline = Date.now() + 20 * 60_000;
  while (Date.now() < deadline) {
    const deploy = ((await render(`/services/${serviceId}/deploys?limit=1`)) as any[])[0]?.deploy;
    if (deploy && ["live", "build_failed", "update_failed", "canceled"].includes(deploy.status)) {
      console.log(`deploy: ${deploy.status}`);
      break;
    }
    await sleep(10_000);
  }
  for (let i = 0; i < 30 && (await http(`${url}/health`)).status !== 200; i++) await sleep(5000);
  console.log(`status before setup: ${(await http(`${url}/admin/api/cms/setup/status`)).body.slice(0, 160)}`);

  // Retry a 502 right after going live, and say so: it tells whether Render's cutover is the cause.
  let setup = { status: 0, body: "" };
  for (let attempt = 1; attempt <= 4; attempt++) {
    setup = await http(`${url}/admin/api/cms/setup`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: url },
      body: JSON.stringify({ siteName: "Spike", email: "spike@example.com", password: "a-long-spike-password-123" }),
    });
    console.log(`setup attempt ${attempt}: ${setup.status}`);
    if (setup.status !== 502) break;
    await sleep(10_000);
  }

  const ownerIdForPatch = ownerId;
  await render(`/services/${serviceId}`, { method: "PATCH", body: { image: { ownerId: ownerIdForPatch, imagePath: "ghcr.io/corebunch/instatic:0.0.21" } } });
  const before = ((await render(`/services/${serviceId}/deploys?limit=1`)) as any[])[0]?.deploy?.id;
  await render(`/services/${serviceId}/deploys`, { method: "POST", body: {} });
  const upgradeDeadline = Date.now() + 20 * 60_000;
  while (Date.now() < upgradeDeadline) {
    const deploy = ((await render(`/services/${serviceId}/deploys?limit=1`)) as any[])[0]?.deploy;
    if (deploy && deploy.id !== before && ["live", "build_failed", "update_failed", "canceled"].includes(deploy.status)) {
      console.log(`upgrade deploy: ${deploy.status}`);
      break;
    }
    await sleep(10_000);
  }
  let status = { status: 0, body: "" };
  for (let i = 0; i < 30; i++) {
    status = await http(`${url}/admin/api/cms/setup/status`);
    if (status.status === 200) break;
    await sleep(5000);
  }
  console.log(`after upgrade: ${status.status} ${status.body.slice(0, 120)}`);
  console.log(`data kept across the upgrade: ${status.status === 200 && JSON.parse(status.body).needsSetup === false ? "YES" : "NO"}`);
} catch (error) {
  console.log(`✗ ${error instanceof Error ? error.message : String(error)}`);
} finally {
  if (serviceId) {
    await render(`/services/${serviceId}`, { method: "DELETE" }).then(
      () => console.log("\ncleanup: deleted the spike service"),
      (error: unknown) => console.log(`\ncleanup FAILED: ${String(error)}`),
    );
  }
}
