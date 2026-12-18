import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { renderCandidate } from "../src/release-helper/render";
import {
  candidateOf,
  ENGINE_HOLDS_FIXTURE,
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
  it("discards a stored channel without relaxing validation of other platform fields", async () => {
    const rootDir = instanceFrom(GENERATION_FIXTURE);
    roots.push(rootDir);
    const infraDir = join(rootDir, "infra", "docker");
    const file = coreServices.currentConfigurationFile(infraDir, "resolved-config.generated.json");
    const generation = JSON.parse(readFileSync(file, "utf8"));
    generation.platform.releaseSelector = { source: "database", value: "main" };
    writeFileSync(file, JSON.stringify(generation));
    expect(coreServices.readAppliedPlatformConfiguration(infraDir)).not.toHaveProperty(
      "releaseSelector",
    );
    const render = await renderCandidate({
      rootDir,
      update: { to: candidateOf(releaseWith({})) },
      commit: false,
    });
    roots.push(dirname(render.composeFile));
    const compose = parseYaml(readFileSync(render.composeFile, "utf8"));
    expect(compose.services).not.toHaveProperty("ops-agent");
    generation.platform.unrecognized = { source: "host" };
    writeFileSync(file, JSON.stringify(generation));
    expect(() => coreServices.readAppliedPlatformConfiguration(infraDir)).toThrow(/unrecognized/i);
  });

  it("renderCandidate renders from the version-1 generation fixture", async () => {
    // Frozen once released: a later release's helper renders from what this release committed.
    expect(sha256SumsOf(GENERATION_FIXTURE)).toBe(
      readFileSync(join(GENERATION_FIXTURE, "SHA256SUMS"), "utf8"),
    );
    const rootDir = instanceFrom(GENERATION_FIXTURE);
    roots.push(rootDir);
    const infraDir = join(rootDir, "infra", "docker");
    const previous = coreServices.readAppliedRelease(infraDir);
    if (!previous) throw new Error("Missing version-1 release");
    expect(previous.manifest.images.cli).toContain("/ops-agent@sha256:");
    expect(coreServices.canonicalReleaseManifest(previous.manifest)).toBe(
      readFileSync(join(GENERATION_FIXTURE, "release-manifest.json"), "utf8"),
    );
    const selected = coreServices.readServiceSelectionFile(infraDir) ?? [];
    coreServices.writeServiceSelectionFile(infraDir, [...selected, "ops-agent"]);
    const candidate = candidateOf(
      releaseWith({ api: `ghcr.io/openmapx/api@sha256:${"9".repeat(64)}` }, "v1.0.2"),
    );

    const render = await renderCandidate({ rootDir, update: { to: candidate }, commit: false });
    roots.push(join(render.composeFile, ".."));

    expect(render).toMatchObject({
      enabledServiceIds: expect.arrayContaining(["api", "postgis", "brouter"]),
      held: {},
    });
    expect(render.enabledServiceIds).not.toContain("ops-agent");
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
    expect(environment("api")).toMatchObject({
      RETENTION_BACKUP_DAYS: "${RETENTION_BACKUP_DAYS:-30}",
    });
    expect(environment("data-manager")).toMatchObject({ OPENMAPX_REGION: "europe/germany" });
  });
});

describe("engine-holds.json, version 1", () => {
  const holdsFixture = join(ENGINE_HOLDS_FIXTURE, "engine-holds.json");
  const fixtureHolds = () => JSON.parse(readFileSync(holdsFixture, "utf8")).holds;

  it("a generation recording the version-1 fixture reads its holds", () => {
    // Frozen once released: a later release reads the holds this release committed.
    expect(sha256SumsOf(ENGINE_HOLDS_FIXTURE)).toBe(
      readFileSync(join(ENGINE_HOLDS_FIXTURE, "SHA256SUMS"), "utf8"),
    );
    const rootDir = instanceFrom(GENERATION_FIXTURE);
    roots.push(rootDir);
    const infraDir = join(rootDir, "infra", "docker");
    const revisionId = coreServices.currentConfigurationGeneration(infraDir) ?? "";
    writeFileSync(
      join(
        dirname(coreServices.configurationGenerationComposeFile(infraDir, revisionId)),
        coreServices.GENERATION_ENGINE_HOLDS_FILE,
      ),
      readFileSync(holdsFixture),
      { mode: 0o400 },
    );
    expect(coreServices.readEngineHolds(infraDir)).toEqual([
      {
        serviceId: "postgis",
        imageMajor: 19,
        foundMajors: [18],
        heldImage: expect.stringMatching(/^ghcr\.io\/baosystems\/postgis:18-/),
      },
    ]);
  });

  it("a commit writes the fixture's bytes for the same holds", async () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-engine-holds-"));
    roots.push(root);
    const infraDir = join(root, "infra", "docker");
    mkdirSync(infraDir, { recursive: true });
    const { revisionId } = await coreServices.commitConfigurationGeneration({
      infraDir,
      services: [
        {
          manifest: {
            id: "postgis",
            name: "postgis",
            version: "1.0.0",
            quality: "built-in",
            container: { image: "example/postgis", tag: "18" },
          },
          directory: "/trusted/services/postgis",
          isBuiltIn: true,
          enabled: true,
        },
      ],
      input: {
        domain: "maps.example.org",
        selectedRoots: ["postgis"],
        serviceConfigs: [],
        serviceSecrets: [],
      },
      release: null,
      engineHolds: fixtureHolds(),
    });
    const written = join(
      dirname(coreServices.configurationGenerationComposeFile(infraDir, revisionId)),
      coreServices.GENERATION_ENGINE_HOLDS_FILE,
    );
    expect(readFileSync(written, "utf8")).toBe(readFileSync(holdsFixture, "utf8"));
  });
});
