import { globSync, readFileSync } from "node:fs";
import { extensionAdminOperations } from "@openmapx/core/api-contracts";
import type { services as coreServices } from "@openmapx/core/server";
import { describe, expect, it, vi } from "vitest";

const where = vi.hoisted(() => vi.fn());
vi.mock("../../db", () => ({ db: { select: () => ({ from: () => ({ where }) }) } }));

const { assertNamesClaimable, assertExtensionIdRoutable, extensionNameClaims, publisherKey } =
  await import("../extension-name-claims");
const { ExtensionPreflightError } = await import("../extension-errors");

type ExtensionManifest = coreServices.ExtensionManifest;
type ServiceManifest = coreServices.ServiceManifest;

const repo = "https://github.com/someone/openconditions";
const manifestUrl = "https://raw.githubusercontent.com/someone/thing/v1.2.0/extension.json";

const extension = {
  id: "openconditions",
  name: "OpenConditions",
  version: "0.9.0",
  platform: "1.0",
  services: [
    { repo, service: "openconditions-ingest" },
    { repo, service: "openconditions-contributions-api" },
  ],
  integrations: [
    { artifact: "https://example.test/oc.tar.gz", sha256: "a".repeat(64), id: "openconditions" },
    { artifact: "https://example.test/cr.tar.gz", sha256: "b".repeat(64), id: "crowd-reports" },
  ],
} as ExtensionManifest;

const openConditionsVerified = {
  manifest: extension,
  sourceTrust: "verified" as const,
  catalogUrl: "https://example.test/catalog.json",
};

function service(id: string, role: { name: string; privileges: string[] }): ServiceManifest {
  return {
    id,
    name: id,
    version: "0.9.0",
    quality: "community",
    container: { image: `ghcr.io/example/${id}`, tag: "0.9.0", memory: "256m" },
    requests: { platformServices: ["postgis"], database: { roles: [role] } },
  } as ServiceManifest;
}

const serviceManifests = new Map<string, ServiceManifest>([
  [
    "openconditions-ingest",
    service("openconditions-ingest", {
      name: "openconditions_ingest",
      privileges: ["create-schema:conditions"],
    }),
  ],
  [
    "openconditions-contributions-api",
    service("openconditions-contributions-api", {
      name: "openconditions_contributions",
      privileges: ["use-schema:conditions"],
    }),
  ],
]);

describe("extension name claims", () => {
  it("derives the claims of a verified extension, all bound to the catalogue", () => {
    expect(extensionNameClaims(openConditionsVerified, serviceManifests)).toEqual([
      { kind: "database-role", name: "openconditions_contributions", source: "verified" },
      { kind: "database-role", name: "openconditions_ingest", source: "verified" },
      { kind: "database-schema", name: "conditions", source: "verified" },
      {
        kind: "extension",
        name: "openconditions",
        source: '["verified","catalog:https://example.test/catalog.json"]',
      },
      {
        kind: "integration",
        name: "crowd-reports",
        source: "catalog:https://example.test/catalog.json",
      },
      {
        kind: "integration",
        name: "openconditions",
        source: "catalog:https://example.test/catalog.json",
      },
      { kind: "service", name: "openconditions-contributions-api", source: "verified" },
      { kind: "service", name: "openconditions-ingest", source: "verified" },
    ]);
  });

  it("binds a community extension's service, role and schema names to the repository", () => {
    const claims = extensionNameClaims(
      { manifest: extension, sourceTrust: "community", sourceUrl: manifestUrl },
      serviceManifests,
    );
    expect(
      claims
        .filter((claim) => claim.kind !== "integration" && claim.kind !== "extension")
        .every((c) => c.source === repo),
    ).toBe(true);
    expect(claims.find((claim) => claim.kind === "integration")?.source).toBe(manifestUrl);
  });

  it("protects kept settings when a different publisher replaces every component", async () => {
    const original = {
      manifest: extension,
      sourceTrust: "community" as const,
      sourceUrl: "https://example.test/public/extensions/alice/extension.json",
    };
    where.mockResolvedValue(
      extensionNameClaims(original, serviceManifests).map((claim) => ({
        ...claim,
        extensionId: extension.id,
      })),
    );
    const manifest = {
      ...extension,
      services: [{ service: "replacement", repo: "https://github.com/other/new" }],
      integrations: [],
    };
    const reinstall = (sourceUrl: string) =>
      assertNamesClaimable(
        extension.id,
        extensionNameClaims({ ...original, manifest, sourceUrl }, new Map()),
      );
    await expect(reinstall(original.sourceUrl)).resolves.toBeUndefined();
    await expect(
      reinstall("https://example.test/public/extensions/bob/extension.json"),
    ).rejects.toThrow(/same source.*purge/i);
    await expect(
      reinstall("https://raw.githubusercontent.com/other/new/main/extension.json"),
    ).rejects.toThrow(/same source.*purge/i);
  });

  it("binds linked manifests to the winning catalog even if their URL changes", () => {
    const source = (catalogUrl: string, sourceUrl: string) =>
      extensionNameClaims(
        { manifest: extension, sourceTrust: "community", catalogUrl, sourceUrl },
        serviceManifests,
      ).find((claim) => claim.kind === "extension")?.source;
    const a = "https://example.test/team/releases/a.json";
    const b = "https://example.test/team/releases/b.json";
    expect(source(a, manifestUrl)).not.toBe(source(b, manifestUrl));
    expect(source(a, manifestUrl)).toBe(
      source(a, "https://other.example.test/next/extension.json"),
    );
  });

  it("distinguishes inline publishers sharing a directory", () => {
    const source = (file: string) =>
      extensionNameClaims(
        {
          ...openConditionsVerified,
          sourceTrust: "community",
          catalogUrl: `https://example.test/team/releases/${file}.json`,
        },
        serviceManifests,
      ).find((claim) => claim.kind === "integration")?.source;
    expect(source("a")).not.toBe(source("b"));
  });

  it("claims no role or schema for a service whose manifest it was not given", () => {
    expect(
      extensionNameClaims(openConditionsVerified, new Map()).map((claim) => claim.kind),
    ).toEqual(["extension", "integration", "integration", "service", "service"]);
  });

  it("canonicalizes the full direct URL and distinguishes the same URL used as a catalog", () => {
    const url = "https://example.test/team/releases/a.json";
    expect(publisherKey("https://EXAMPLE.test:443/team/./releases/a.json")).toBe(url);
    expect(publisherKey(url, url)).not.toBe(publisherKey(url));
    expect(publisherKey()).toBe("local");
  });

  it("reserves every fixed admin route and built-in component id", () => {
    const prefix = "/api/admin/extensions/";
    for (const { path } of Object.values(extensionAdminOperations)) {
      if (!path.startsWith(prefix)) continue;
      const segment = path.slice(prefix.length).split("/")[0];
      if (segment && !segment.startsWith(":"))
        expect(() => assertExtensionIdRoutable(segment)).toThrow(ExtensionPreflightError);
    }
    const root = new URL("../../../../../", import.meta.url);
    for (const pattern of ["services/*/service.json", "integrations/*/manifest.json"]) {
      const paths = globSync(pattern, { cwd: root }).filter((path) => !path.includes("/_"));
      expect(paths.length).toBeGreaterThan(0);
      for (const path of paths) {
        const { id } = JSON.parse(readFileSync(new URL(path, root), "utf8"));
        expect(
          () => assertExtensionIdRoutable(id),
          `${path}: Reserve built-in service IDs explicitly and prefix new integration IDs with openmapx-.`,
        ).toThrow(ExtensionPreflightError);
      }
    }
    expect(() => assertExtensionIdRoutable("openconditions")).not.toThrow();
  });
});
