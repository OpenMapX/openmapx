import { describe, expect, expectTypeOf, it } from "vitest";
import type { ListAdminInstalledExtensions200ExtensionsItem } from "../generated/admin/extension-models/listAdminInstalledExtensions200ExtensionsItem";
import { routeJsonSchema } from "../schema";
import type { AdminOperation } from "./admin";
import * as contracts from "./index";

const inventory = [
  ["listAdminExtensionCatalog", "GET", "/catalog", 200, false, false],
  ["getAdminExtensionCatalogEntry", "GET", "/catalog/:id", 200, true, false],
  ["listAdminInstalledExtensions", "GET", "/installed", 200, false, false],
  ["previewAdminExtensionInstall", "POST", "/install-preview", 200, true, false],
  ["installAdminExtension", "POST", "/install", 202, true, false],
  ["updateAdminExtension", "POST", "/:id/update", 202, true, false],
  ["removeAdminExtension", "DELETE", "/:id", 202, true, true],
  ["listAdminExtensionSources", "GET", "/sources", 200, false, false],
  ["addAdminExtensionSource", "POST", "/sources", 200, false, false],
  ["removeAdminExtensionSource", "DELETE", "/sources", 200, false, false],
  ["refreshAdminExtensionCatalog", "POST", "/refresh-catalog", 200, false, false],
  ["getAdminExtensionSettings", "GET", "/:id/settings", 200, true, false],
  ["updateAdminExtensionSettings", "PUT", "/:id/settings", 202, true, true],
  ["enableAdminExtension", "POST", "/:id/enable", 202, true, true],
  ["disableAdminExtension", "POST", "/:id/disable", 202, true, true],
  ["purgeAdminExtension", "POST", "/:id/purge", 202, false, true],
  ["listAdminRetainedExtensions", "GET", "/retained", 200, false, false],
  ["setAdminExtensionPrereleases", "PUT", "/:id/prereleases", 200, false, false],
] as const;
const rating = {
  score: 3,
  grants: [],
  hostPorts: 2,
  secretCount: 1,
  deploymentVariables: ["PUBLIC_URL"],
  factors: ["host ports"],
};
const base = {
  id: "catalog / identity",
  name: "Synthetic bundle",
  summary: "Summary",
  description: "Details",
  author: "Example",
  homepage: "editorial value",
  icon: "icon",
  screenshots: ["image"],
  categories: ["tools"],
  tags: ["maps"],
  minPlatform: "unknown",
  lastUpdated: "editorial date",
  manifest: "raw manifest value",
  manifestSha256: "a".repeat(64),
  featured: true,
  trust: "verified",
  services: [
    {
      repo: "https://example.org/repo",
      ref: "v1",
      service: "example",
      metadata: { nested: [null, { future: true }] },
    },
  ],
  integrations: [
    {
      artifact: "https://example.org/a.tgz",
      sha256: "b".repeat(64),
      id: "example-ui",
      extra: { labels: ["x"] },
    },
  ],
  future: { nested: [null, 1, true, { deep: "retained" }] },
};
const entry = {
  ...base,
  components: { services: 1, integrations: 1 },
  compatible: true,
  platformVersion: "1",
  installed: false,
  installedVersion: null,
  installedCritical: null,
  hasUpdate: false,
  removed: null,
  critical: null,
  prereleaseAvailable: false,
  status: "stale-revocation-data",
  prerelease: false,
  showPrereleases: false,
  changelog: null,
};
const previewHostPort = { host: 8080, container: 80, protocol: "tcp", bindAddress: "127.0.0.1" };
const previewService = {
  id: "example",
  name: "Example",
  version: "1",
  optional: false,
  repositoryCommit: "a".repeat(40),
  imageDigest: `sha256:${"c".repeat(64)}`,
  hostPorts: [
    previewHostPort,
    { host: 65535, container: 1, protocol: "udp", bindAddress: "0.0.0.0" },
  ],
  grants: [
    { id: "host-path:/srv/data:ro", kind: "host-path", subject: "/srv/data", risk: "elevated" },
    { id: "privileged", kind: "privileged", risk: "host" },
  ],
  securityRating: rating,
};
const preview = {
  extension: { id: "example", name: "Synthetic", version: "opaque version" },
  sourceTrust: "community",
  sourceUrl: "https://example.test/extension.json",
  changelog: null,
  code: { backend: true, web: false },
  integrations: [{ id: "example-ui", sha256: "b".repeat(64), backend: true, web: false }],
  services: [previewService],
  databaseRoles: [
    {
      name: "example_writer",
      serviceIds: ["example"],
      createSchemas: ["example"],
      searchPath: ["example", "extensions"],
    },
  ],
  missingHostPaths: [],
  providedCapabilities: [],
  settings: [
    {
      key: "instanceId",
      secret: false,
      generated: false,
      required: true,
      hasValue: false,
      targets: [{ component: "service:example", key: "INSTANCE_ID" }],
    },
    {
      key: "feedToken",
      secret: true,
      generated: true,
      required: false,
      hasValue: true,
      targets: [{ capability: "road-conditions-feed" }],
    },
  ],
  changes: {
    grants: [{ serviceId: "example", added: ["privileged"], removed: [] }],
    addedHostPorts: ["8080/tcp/127.0.0.1"],
    addedRequiredSettings: ["instanceId"],
    addedIntegrations: ["example-ui"],
    addedCode: { backend: true, web: false },
    trustChange: { from: "verified", to: "community" },
    reviewRequired: true,
  },
  warnings: ['Service "example" asks to reach "overpass", which is not enabled on this instance'],
  problems: [],
  confirmation: "b".repeat(64),
};

describe("complete extension administration contracts", () => {
  it("allows unknown installed comparisons while keeping catalog comparisons boolean", () => {
    expectTypeOf<contracts.AdminInstalledExtension["hasUpdate"]>().toEqualTypeOf<boolean | null>();
    expectTypeOf<ListAdminInstalledExtensions200ExtensionsItem["hasUpdate"]>().toEqualTypeOf<
      boolean | null
    >();
    const shape = contracts.adminExtensionInstalledSchema.shape.hasUpdate;
    for (const value of [true, false, null]) expect(shape.parse(value)).toBe(value);
    expect(shape.safeParse(undefined).success).toBe(false);
    expect(
      contracts.adminExtensionCatalogEntrySchema.safeParse({ ...entry, hasUpdate: null }).success,
    ).toBe(false);
  });
  it("exports exactly the eighteen literal method/path/auth/status contracts", () => {
    const operations = contracts.extensionAdminOperations;
    expect(Object.keys(operations)).toHaveLength(18);
    expect(Object.keys(operations).sort()).toEqual(inventory.map(([id]) => id).sort());
    for (const [id, method, path, success, notFound, conflict] of inventory) {
      const operation = operations[id];
      expect(operation).toMatchObject({
        method,
        path: `/api/admin/extensions${path}`,
        auth: "admin",
      });
      expect(
        Object.keys(operation.responses)
          .map(Number)
          .sort((a, b) => a - b),
      ).toEqual(
        [
          success,
          400,
          401,
          403,
          413,
          415,
          429,
          500,
          ...(notFound ? [404] : []),
          ...(conflict ? [409] : []),
        ].sort((a, b) => a - b),
      );
      for (const response of Object.values(operation.responses)) expect(response.kind).toBe("json");
      expect(operation.responses[429].headers?.safeParse({ "retry-after": "30" }).success).toBe(
        true,
      );
      expect(operation.responses[429].headers?.safeParse({ "retry-after": "1.5" }).success).toBe(
        false,
      );
    }
  });
  it("preserves all catalog fields and nested inline JSON without inventing version or defaults", () => {
    const parsed = contracts.adminExtensionCatalogEntrySchema.parse(entry);
    expect(parsed).toEqual(entry);
    expect(parsed).not.toHaveProperty("version");
    expect(parsed.services?.[0]).not.toHaveProperty("default");
    expectTypeOf(parsed.services?.[0]?.repo).toEqualTypeOf<string | undefined>();
    expectTypeOf(parsed.version).toEqualTypeOf<string | undefined>();
    const sparse = {
      id: "unknown",
      name: "Unknown",
      components: { services: 0, integrations: 0 },
      compatible: true,
      platformVersion: "1",
      installed: false,
      installedVersion: null,
      installedCritical: null,
      hasUpdate: false,
      removed: null,
      critical: null,
      prereleaseAvailable: false,
      status: "community",
      prerelease: true,
      showPrereleases: true,
      changelog: "https://example.org/changes",
    };
    expect(contracts.adminExtensionCatalogEntrySchema.parse(sparse)).toEqual(sparse);
    for (const status of ["verified", "community", "revoked", "stale-revocation-data"]) {
      expect(contracts.adminExtensionCatalogEntrySchema.parse({ ...entry, status }).status).toBe(
        status,
      );
    }
    const unpinned = {
      ...entry,
      services: [{ repo: "https://example.org/repo", service: "example" }],
    };
    expect(contracts.adminExtensionCatalogEntrySchema.parse(unpinned)).toEqual(unpinned);
    expect(
      contracts.adminExtensionCatalogSchema.parse({
        entries: [entry],
        total: 1,
        revocationDataStale: true,
        revocationCheckedAt: "2026-12-01T00:00:00.000Z",
        revocationCheckEnabled: true,
        catalogSource: { mode: "latest", read: "pinned-fallback" },
      }),
    ).toEqual({
      entries: [entry],
      total: 1,
      revocationDataStale: true,
      revocationCheckedAt: "2026-12-01T00:00:00.000Z",
      revocationCheckEnabled: true,
      catalogSource: { mode: "latest", read: "pinned-fallback" },
    });
    for (const read of ["latest", "pinned", "pinned-fallback", "override", "unavailable"])
      expect(
        contracts.adminExtensionCatalogSchema.safeParse({
          entries: [],
          total: 0,
          revocationDataStale: false,
          revocationCheckedAt: null,
          revocationCheckEnabled: false,
          catalogSource: { mode: "latest", read },
        }).success,
      ).toBe(true);
    expect(
      contracts.adminExtensionCatalogEntrySchema.parse({
        ...entry,
        version: "not semver",
        critical: { reason: "advisory", maxVersion: "opaque" },
        removed: "reason",
        status: "revoked",
      }),
    ).toMatchObject({ version: "not semver", status: "revoked" });
    const detail = {
      ...base,
      componentList: [{ kind: "service", id: "example" }],
      compatible: true,
      platformVersion: "1",
      removed: null,
      critical: null,
      prereleaseAvailable: false,
    };
    expect(contracts.adminExtensionCatalogDetailSchema.parse(detail)).toEqual(detail);
    expect(contracts.adminExtensionCatalogDetailSchema.parse(detail)).not.toHaveProperty("status");
    expect(
      contracts.adminExtensionCatalogDetailSchema.parse({ ...detail, componentList: [] })
        .componentList,
    ).toEqual([]);
  });
  it("emits portable route schemas for every request/response while retaining JSON catchalls", () => {
    for (const [id, operation] of Object.entries(contracts.extensionAdminOperations) as [
      string,
      AdminOperation,
    ][]) {
      for (const [part, schema] of Object.entries(operation.request ?? {})) {
        expect(() =>
          routeJsonSchema(schema, { identity: `${id}${part}`, io: "output" }),
        ).not.toThrow();
      }
      for (const [status, response] of Object.entries(operation.responses)) {
        if (response.kind !== "json") throw new Error("Extension operations are JSON only");
        expect(() =>
          routeJsonSchema(response.schema, { identity: `${id}${status}`, io: "output" }),
        ).not.toThrow();
      }
    }
    const emitted = routeJsonSchema(contracts.adminExtensionCatalogEntrySchema, {
      identity: "ExtensionEntry",
      io: "output",
    });
    expect(emitted.additionalProperties).toBeTypeOf("object");
    expect(emitted).toMatchObject({
      properties: { services: { items: { additionalProperties: expect.any(Object) } } },
    });
    expect(emitted.required).not.toContain("version");
  });
  it("rejects malformed known catalog fields, non-JSON and own proto keys at any depth", () => {
    for (const patch of [
      { version: null },
      { status: "clean" },
      { components: { services: -1, integrations: 0 } },
      { manifestSha256: "bad" },
      { trust: "trusted" },
      { featured: 1 },
      { tags: [1] },
      { services: [{ repo: "https://example.org", service: 2 }] },
      { integrations: [{ artifact: "https://example.org", id: "example", sha256: "bad" }] },
      { future: undefined },
      { future: new Date() },
      { future: () => 1 },
      { future: NaN },
      { future: { deep: JSON.parse('{"__proto__":null}') } },
    ]) {
      expect(
        contracts.adminExtensionCatalogEntrySchema.safeParse({ ...entry, ...patch }).success,
      ).toBe(false);
    }
    expect(
      contracts.adminExtensionCatalogEntrySchema.safeParse({
        ...entry,
        services: [{ ...base.services[0], metadata: { bad: undefined } }],
      }).success,
    ).toBe(false);
  });
  it("keeps installed projection nulls and absence of enrichment, with strict kinds/trust/ISO dates", () => {
    const installed = {
      id: "example",
      name: "Example",
      sourceTrust: "built-in",
      installedVersion: "opaque",
      sourceUrl: null,
      installedAt: "2026-10-21T10:00:00.000Z",
      updatedAt: "2026-10-21T10:00:00+02:00",
      components: [{ kind: "integration", componentId: "example-ui" }],
      hasUpdate: false,
      latestVersion: null,
      critical: null,
      enabled: false,
      disabledReason: "advisory",
      advisoryKey: "d".repeat(64),
      advisoryAcknowledged: false,
      pendingErasures: 0,
      showPrereleases: false,
      prereleaseAvailable: false,
      changelog: null,
      hasSettings: true,
    };
    expect(contracts.adminExtensionInstalledSchema.parse(installed)).toEqual(installed);
    expect(
      contracts.adminExtensionInstalledSchema.parse({
        ...installed,
        components: [
          { kind: "service", componentId: "example", enabled: true, securityRating: rating },
        ],
      }).components[0]?.securityRating,
    ).toEqual(rating);
    for (const patch of [
      { sourceTrust: "other" },
      { installedAt: "yesterday" },
      { latestVersion: 1 },
      { critical: { reason: "advisory", extra: true } },
      { components: [{ kind: "other", componentId: "x" }] },
      { components: [{ kind: "service", componentId: "x", enabled: null }] },
      { manifest: {} },
    ])
      expect(
        contracts.adminExtensionInstalledSchema.safeParse({ ...installed, ...patch }).success,
      ).toBe(false);
  });
  it("validates the entire exact preview, security rating and every effective port without defaults", () => {
    expect(contracts.adminExtensionInstallPreviewSchema.parse(preview)).toEqual(preview);
    for (const field of Object.keys(rating)) {
      const incomplete: Record<string, unknown> = { ...rating };
      delete incomplete[field];
      expect(contracts.adminExtensionSecurityRatingSchema.safeParse(incomplete).success).toBe(
        false,
      );
    }
    for (const patch of [
      { score: 0 },
      { score: 9 },
      { score: 1.5 },
      { hostPorts: -1 },
      { secretCount: Number.MAX_SAFE_INTEGER + 1 },
      { deploymentVariables: [1] },
      { grants: [1] },
      { requiresBuiltIn: false },
      { extra: true },
    ])
      expect(
        contracts.adminExtensionSecurityRatingSchema.safeParse({ ...rating, ...patch }).success,
      ).toBe(false);
    expect(
      contracts.adminExtensionInstallPreviewSchema.parse({
        ...preview,
        changes: null,
        problems: ['Service id "example" belongs to extension "other"'],
        confirmation: null,
      }).confirmation,
    ).toBeNull();
    for (const patch of [
      { confirmation: "A".repeat(64) },
      { confirmation: "a".repeat(63) },
      { requiresHostPortConfirmation: true },
      { problems: undefined },
      { changes: { reviewRequired: true } },
      { settings: [{ key: "x" }] },
      { extra: true },
    ])
      expect(
        contracts.adminExtensionInstallPreviewSchema.safeParse({ ...preview, ...patch }).success,
      ).toBe(false);
    for (const patch of [
      { repositoryCommit: "a".repeat(39) },
      { repositoryCommit: "A".repeat(40) },
      { imageDigest: "sha256:short" },
      { optional: undefined },
      { grants: [{ id: "gpu", kind: "gpu", risk: "low" }] },
      { securityRating: { ...rating, deploymentVariables: undefined } },
      ...[
        { host: 0 },
        { host: 65536 },
        { container: 1.5 },
        { protocol: "sctp" },
        { protocol: undefined },
        { bindAddress: undefined },
      ].map((port) => ({ hostPorts: [{ ...previewHostPort, ...port }] })),
    ])
      expect(
        contracts.adminExtensionInstallPreviewSchema.safeParse({
          ...preview,
          services: [{ ...previewService, ...patch }],
        }).success,
      ).toBe(false);
  });
  it("accepts scalar query fallbacks, both selectors, opaque confirmation and absent optional bodies", () => {
    expect(
      contracts.adminExtensionCatalogQuerySchema.parse({
        q: "",
        category: "x",
        trust: "future",
        type: "fallback",
        sort: "fallback",
      }),
    ).toEqual({ q: "", category: "x", trust: "future", type: "fallback", sort: "fallback" });
    expect(contracts.adminExtensionCatalogQuerySchema.parse({})).toEqual({});
    for (const query of [{ q: ["a", "b"] }, { type: {} }, { sort: null }, { extra: "x" }])
      expect(contracts.adminExtensionCatalogQuerySchema.safeParse(query).success).toBe(false);
    const confirmation = "c".repeat(64);
    for (const input of [
      { id: "catalog / id", manifestUrl: "not a URL", confirmation },
      { id: "", manifestUrl: "raw", confirmation, settings: { instanceId: "maps.example.org" } },
      { id: "x", manifestUrl: "", confirmation },
    ])
      expect(contracts.adminExtensionInstallRequestSchema.parse(input)).toEqual(input);
    for (const input of [
      { id: "x" },
      { id: "", manifestUrl: "", confirmation },
      { id: 1, confirmation },
      { id: "x", confirmation: "C".repeat(64) },
      { id: "x", confirmation, sourceTrust: "verified" },
      { id: "x", confirmation, hostPortConfirmation: confirmation },
      { id: "x", confirmation, settings: { key: 1 } },
      null,
    ])
      expect(contracts.adminExtensionInstallRequestSchema.safeParse(input).success).toBe(false);
    for (const input of [{ id: "x" }, { id: "", manifestUrl: "raw" }])
      expect(contracts.adminExtensionPreviewRequestSchema.parse(input)).toEqual(input);
    for (const input of [{}, { id: "x", confirmation }, null])
      expect(contracts.adminExtensionPreviewRequestSchema.safeParse(input).success).toBe(false);
    expect(contracts.adminExtensionUpdateRequestSchema.parse(undefined)).toBeUndefined();
    expect(
      contracts.adminExtensionUpdateRequestSchema.parse({ confirmation, backup: false }),
    ).toEqual({ confirmation, backup: false });
    for (const input of [
      null,
      { id: "x" },
      { backup: "no" },
      { confirmation: "" },
      { hostPortConfirmation: confirmation },
    ])
      expect(contracts.adminExtensionUpdateRequestSchema.safeParse(input).success).toBe(false);
    expect(contracts.adminExtensionEmptyMutationSchema.parse(undefined)).toBeUndefined();
    expect(contracts.adminExtensionEmptyMutationSchema.parse({})).toEqual({});
    for (const input of [null, { extra: true }])
      expect(contracts.adminExtensionEmptyMutationSchema.safeParse(input).success).toBe(false);
  });
  it("keeps source identity and separates accepted jobs, synchronous ok and refresh counts", () => {
    expect(
      contracts.adminExtensionSourceAddSchema.parse({ url: " raw identity ", label: " " }),
    ).toEqual({ url: " raw identity ", label: " " });
    expect(contracts.adminExtensionSourceRemoveSchema.parse({ url: "not a URL" })).toEqual({
      url: "not a URL",
    });
    expect(
      contracts.adminExtensionSourcesSchema.parse({
        sources: [{ url: "raw", label: "Source", isDefault: true }],
      }),
    ).toEqual({ sources: [{ url: "raw", label: "Source", isDefault: true }] });
    for (const input of [
      { url: "", label: "x" },
      { url: "x", label: "" },
      { url: "x", label: 1 },
      { url: "x", label: "x", extra: true },
    ])
      expect(contracts.adminExtensionSourceAddSchema.safeParse(input).success).toBe(false);
    expect(contracts.adminExtensionAcceptedSchema.parse({ jobId: "job" })).toEqual({
      jobId: "job",
    });
    for (const input of [{ jobId: "" }, { jobId: "job", ok: true }, { ok: true }, {}])
      expect(contracts.adminExtensionAcceptedSchema.safeParse(input).success).toBe(false);
    expect(contracts.adminExtensionOkSchema.safeParse({ ok: true }).success).toBe(true);
    expect(
      contracts.adminExtensionRefreshSchema.safeParse({ entries: 0, warnings: [] }).success,
    ).toBe(true);
    for (const input of [
      { entries: -1, warnings: [] },
      { entries: 1.5, warnings: [] },
      { entries: 0, warnings: [], ok: true },
      { entries: 0 },
      { ok: true },
    ])
      expect(contracts.adminExtensionRefreshSchema.safeParse(input).success).toBe(false);
  });
});
