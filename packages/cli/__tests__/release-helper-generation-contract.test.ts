import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { renderCandidate } from "../src/release-helper/render";
import {
  candidateOf,
  GENERATION_FIXTURE,
  instanceFrom,
  releaseWith,
  sha256SumsOf,
} from "./helpers/release-helper-instance";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("generation files, version 1", () => {
  it("renderCandidate renders from the version-1 generation fixture", async () => {
    // Frozen once released: a later release's helper renders from what this release committed.
    expect(sha256SumsOf(GENERATION_FIXTURE)).toBe(
      readFileSync(join(GENERATION_FIXTURE, "SHA256SUMS"), "utf8"),
    );
    const rootDir = instanceFrom(GENERATION_FIXTURE);
    roots.push(rootDir);
    const candidate = candidateOf(
      releaseWith({ api: `ghcr.io/openmapx/api@sha256:${"9".repeat(64)}` }, "v1.0.2"),
    );

    const render = await renderCandidate({ rootDir, update: { to: candidate }, commit: false });
    roots.push(join(render.composeFile, ".."));

    expect(render).toMatchObject({
      enabledServiceIds: expect.arrayContaining(["api", "postgis", "brouter"]),
      held: {},
    });
    expect(render.imageReferences[render.enabledServiceIds.indexOf("api")]).toBe(
      `ghcr.io/openmapx/api@sha256:${"9".repeat(64)}`,
    );
    const compose = readFileSync(render.composeFile, "utf8");
    expect(compose).toContain("maps.example.org");
    const environment = (serviceId: string): Record<string, unknown> =>
      parseYaml(compose).services[serviceId].environment;
    // Service configuration: stored values and a key the host environment supplies.
    expect(environment("api")).toMatchObject({
      LOG_LEVEL: "debug",
      RATE_LIMIT_IMAGE_PROXY_WINDOW_MS: "30000",
      RATE_LIMIT_IMAGE_PROXY_MAX_BYTES: `\${SERVICE_API_RATE_LIMIT_IMAGE_PROXY_MAX_BYTES:-}`,
    });
    expect(environment("brouter")).toMatchObject({ REGION: "europe/austria", MAXTHREADS: "4" });
    // The platform section.
    expect(environment("api")).toMatchObject({ RETENTION_BACKUP_DAYS: "14" });
    expect(environment("data-manager")).toMatchObject({ OPENMAPX_REGION: "europe/germany" });
  });
});
