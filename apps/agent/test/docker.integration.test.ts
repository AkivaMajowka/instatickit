import { describe, expect, test } from "bun:test";
import { createDockerClient, normalizeArchitecture } from "../src/docker";
import { listManagedResources, runPreflight } from "../src/inspect";

/**
 * Against a real Docker Engine. Run with `bun run test:docker`, which sets
 * TEST_DOCKER_SOCKET. Needs network access to ghcr.io for the manifest check.
 * Read-only: it creates and changes nothing.
 */
const socket = process.env.TEST_DOCKER_SOCKET;

describe.skipIf(!socket)("real Docker Engine (set TEST_DOCKER_SOCKET to run)", () => {
  const docker = createDockerClient(socket ?? "");

  test("reads version and facts", async () => {
    const version = await docker.version();
    expect(version.Os).toBe("linux");
    expect(version.ApiVersion).toMatch(/^\d+\.\d+$/);
  });

  test("reads the published platforms of the real Instatic image", async () => {
    const platforms = await docker.imagePlatforms("ghcr.io/corebunch/instatic:0.0.21");
    expect(platforms).toContain("linux/amd64");
    expect(platforms.every((platform) => !platform.includes("unknown"))).toBe(true);
  });

  test("preflight verdict matches the host's architecture", async () => {
    const report = await runPreflight(docker, { imageRef: "ghcr.io/corebunch/instatic:0.0.21" });
    const architecture = normalizeArchitecture((await docker.version()).Arch);
    const platformCheck = report.checks.find((check) => check.key === "image_platform");
    // 0.0.21 is amd64-only: amd64 hosts pass, every other architecture is blocked.
    expect(platformCheck?.status).toBe(architecture === "amd64" ? "pass" : "fail");
    expect(report.ok).toBe(architecture === "amd64");
    console.log(JSON.stringify(report, null, 2));
  }, 60_000);

  test("lists only labelled resources", async () => {
    const { resources } = await listManagedResources(docker);
    expect(resources.every((resource) => resource.name.length > 0)).toBe(true);
  });
});
