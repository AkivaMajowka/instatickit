/**
 * Live Railway spike: a throwaway project running Instatic with InstaticKit's
 * railway-v1 profile, then an upgrade. Always deletes the project at the end.
 * Prints no secrets. Results: docs/history/feasibility-reconciliation.md §20.
 *
 *   TOKEN_FILE=<file holding a Railway workspace token> bun scripts/spikes/railway-live.ts
 *
 * Creates billable resources for a few minutes. On the Free plan the workspace
 * must have no other project, and services must sleep when idle.
 */
import { buildInstaticDeployment, generateInstaticSecretKey, instaticImageRef, revealEnvironment } from "../../packages/instatic/src/index";

const token = (await Bun.file(process.env.TOKEN_FILE!).text()).trim();
async function gql(query: string, variables: Record<string, unknown> = {}) {
  const response = await fetch("https://backboard.railway.com/graphql/v2", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await response.json().catch(() => ({}))) as { data?: any; errors?: { message: string }[] };
  if (body.errors?.length) throw new Error(`Railway API: ${body.errors.map((e) => e.message).join("; ")}`);
  return body.data;
}
const step = (message: string) => console.log(`\n▶ ${message}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForDeployment(id: string, label: string) {
  const deadline = Date.now() + 12 * 60_000;
  let last = "";
  while (Date.now() < deadline) {
    const { deployment } = await gql(`query($id: String!) { deployment(id: $id) { status } }`, { id });
    if (deployment.status !== last) console.log(`  ${label}: ${deployment.status}`);
    last = deployment.status;
    if (["SUCCESS", "FAILED", "CRASHED", "REMOVED", "SKIPPED"].includes(deployment.status)) return deployment.status as string;
    await sleep(5000);
  }
  return `TIMEOUT (${last})`;
}

async function http(url: string, init: RequestInit = {}) {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
    return { status: response.status, body: await response.text() };
  } catch (error) {
    return { status: 0, body: String(error) };
  }
}

let projectId: string | null = null;
const results: Record<string, string> = {};
try {
  const { projects } = await gql(`query { projects { edges { node { workspaceId } } } }`);
  const workspaceId = projects.edges[0]?.node.workspaceId;

  step("Create a throwaway project in the workspace");
  const name = `instatickit-spike-${Math.random().toString(36).slice(2, 8)}`;
  let projectCreate: any;
  for (let attempt = 1; ; attempt++) {
    try {
      ({ projectCreate } = await gql(
        `mutation($input: ProjectCreateInput!) { projectCreate(input: $input) { id environments { edges { node { id name } } } } }`,
        { input: { name, workspaceId, defaultEnvironmentName: "production" } },
      ));
      break;
    } catch (error) {
      // Railway allows one new project per 30 seconds per workspace.
      if (attempt >= 4 || !String(error).includes("too quickly")) throw error;
      console.log("  rate limited (1 project per 30 s); waiting 35 s");
      await sleep(35_000);
    }
  }
  projectId = projectCreate.id;
  const environmentId = projectCreate.environments.edges[0].node.id;
  results.projectCreate = `ok (${name})`;
  console.log(`  ${results.projectCreate}`);

  step("Create an empty service, its volume, and a Railway domain");
  const { serviceCreate } = await gql(`mutation($input: ServiceCreateInput!) { serviceCreate(input: $input) { id } }`, {
    input: { projectId, environmentId, name: "instatic" },
  });
  const serviceId = serviceCreate.id;
  const deployment = buildInstaticDeployment("railway-v1", { version: "0.0.20", secretKey: generateInstaticSecretKey(), database: { type: "sqlite" } });
  await gql(`mutation($input: VolumeCreateInput!) { volumeCreate(input: $input) { id } }`, {
    input: { projectId, environmentId, serviceId, mountPath: deployment.config.mounts[0]!.path },
  });
  const { serviceDomainCreate } = await gql(`mutation($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { domain } }`, {
    input: { environmentId, serviceId, targetPort: deployment.config.port },
  });
  const domain = serviceDomainCreate.domain as string;
  results.volumeAndDomain = `ok (${domain})`;
  console.log(`  ${results.volumeAndDomain}`);

  step("Set variables without deploying, then deploy Instatic 0.0.20");
  await gql(`mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }`, {
    input: { projectId, environmentId, serviceId, variables: revealEnvironment(deployment.env), skipDeploys: true },
  });
  await gql(`mutation($s: String!, $e: String!, $input: ServiceInstanceUpdateInput!) { serviceInstanceUpdate(serviceId: $s, environmentId: $e, input: $input) }`, {
    s: serviceId,
    e: environmentId,
    input: { source: { image: deployment.config.imageRef }, healthcheckPath: deployment.config.healthPath, numReplicas: 1, sleepApplication: true },
  });
  const first = (await gql(`mutation($s: String!, $e: String!) { serviceInstanceDeployV2(serviceId: $s, environmentId: $e) }`, { s: serviceId, e: environmentId }))
    .serviceInstanceDeployV2 as string;
  results.firstDeploy = await waitForDeployment(first, "0.0.20");

  step("Check the site, and that PUBLIC_ORIGIN resolved to Railway's domain");
  const { variables } = await gql(`query($p: String!, $e: String!, $s: String!) { variables(projectId: $p, environmentId: $e, serviceId: $s) }`, {
    p: projectId,
    e: environmentId,
    s: serviceId,
  });
  results.publicOrigin = variables.PUBLIC_ORIGIN === `https://${domain}` ? "resolved to the Railway domain" : `unexpected: ${variables.PUBLIC_ORIGIN}`;
  console.log(`  PUBLIC_ORIGIN ${results.publicOrigin}`);
  let health = { status: 0, body: "" };
  for (let i = 0; i < 24 && health.status !== 200; i++) {
    health = await http(`https://${domain}/health`);
    if (health.status !== 200) await sleep(5000);
  }
  results.health = String(health.status);
  console.log(`  /health: ${health.status}`);

  // Instatic's own setup through the public address: accepted only if PUBLIC_ORIGIN is right.
  const setup = await http(`https://${domain}/admin/api/cms/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: `https://${domain}` },
    body: JSON.stringify({ siteName: "Spike", email: "spike@example.com", password: "a-long-spike-password-123" }),
  });
  results.setupThroughOrigin = String(setup.status);
  console.log(`  setup through the Railway domain: ${setup.status}`);

  step("Upgrade to 0.0.21: switch the image and redeploy");
  await gql(`mutation($s: String!, $e: String!, $input: ServiceInstanceUpdateInput!) { serviceInstanceUpdate(serviceId: $s, environmentId: $e, input: $input) }`, {
    s: serviceId,
    e: environmentId,
    input: { source: { image: instaticImageRef("0.0.21") }, sleepApplication: true },
  });
  const second = (await gql(`mutation($s: String!, $e: String!) { serviceInstanceDeployV2(serviceId: $s, environmentId: $e) }`, { s: serviceId, e: environmentId }))
    .serviceInstanceDeployV2 as string;
  results.upgradeDeploy = await waitForDeployment(second, "0.0.21");
  let status = { status: 0, body: "" };
  for (let i = 0; i < 24; i++) {
    status = await http(`https://${domain}/admin/api/cms/setup/status`);
    if (status.status === 200) break;
    await sleep(5000);
  }
  results.dataKeptAcrossUpgrade = status.status === 200 && JSON.parse(status.body).needsSetup === false ? "yes (setup still done)" : `no: ${status.status} ${status.body.slice(0, 120)}`;
  console.log(`  data on the volume after the upgrade: ${results.dataKeptAcrossUpgrade}`);
} catch (error) {
  results.error = error instanceof Error ? error.message : String(error);
  console.log(`\n✗ ${results.error}`);
} finally {
  if (projectId) {
    step("Delete the throwaway project");
    try {
      await gql(`mutation($id: String!) { projectDelete(id: $id) }`, { id: projectId });
      results.cleanup = "deleted";
    } catch (error) {
      results.cleanup = `FAILED: ${error instanceof Error ? error.message : String(error)}`;
    }
    console.log(`  ${results.cleanup}`);
  }
  console.log("\nRESULTS " + JSON.stringify(results, null, 2));
}
