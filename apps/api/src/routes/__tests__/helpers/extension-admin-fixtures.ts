import type {
  AdminExtensionInstallPreview,
  AdminExtensionSecurityRating,
} from "@openmapx/core/api-contracts";

export const extensionCatalogFixture = {
  id: "sample/ext ?#",
  name: "Synthetic extension",
  version: "2.0.0",
  summary: "Fixture",
  description: "Full catalog",
  author: "Synthetic",
  homepage: "https://example.test",
  icon: "box",
  screenshots: ["https://example.test/a.png"],
  categories: ["routing"],
  tags: ["test"],
  minPlatform: "1.0",
  lastUpdated: "2026-10-20",
  featured: true,
  trust: "community" as const,
  prereleaseAvailable: false,
  manifest: "https://example.test/extension.json",
  manifestSha256: "a".repeat(64),
  services: [
    {
      repo: "https://example.test/repo",
      service: "synthetic",
      ref: "a".repeat(40),
      unfamiliar: { array: [null, { keep: true }] },
    },
  ],
  integrations: [
    {
      artifact: "https://example.test/integration.tar.gz",
      id: "synthetic",
      sha256: "b".repeat(64),
      unfamiliar: { nested: [1, false] },
    },
  ],
  unfamiliar: {
    nested: [
      null,
      { schema: { type: "object", properties: { value: { type: "string", examples: ["kept"] } } } },
    ],
  },
};
export const extensionManifestFixture = {
  id: "synthetic-extension",
  name: extensionCatalogFixture.name,
  version: "2.0.0",
  platform: "1.0",
  services: [
    {
      repo: "https://github.com/openmapx/community-fixture.git",
      service: "synthetic",
      ref: "a".repeat(40),
    },
  ],
  integrations: [
    {
      artifact: "https://example.test/integration.tar.gz",
      id: "synthetic-integration",
      sha256: "b".repeat(64),
    },
  ],
  config: [
    { key: "instanceId", targets: [{ component: "service:synthetic", key: "INSTANCE_ID" }] },
    {
      key: "relayToken",
      secret: true,
      targets: [{ component: "integration:synthetic-integration", key: "token" }],
    },
  ],
};
export const extensionServiceFixture = {
  id: "synthetic",
  name: "Synthetic service",
  version: "1.0.0",
  description: "Fixture",
  quality: "community" as const,
  container: {
    image: "example/service",
    tag: "1",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal deployment variable is fixture data.
    environment: { LABEL: "${SYNTHETIC_LABEL}" },
  },
  exposure: {
    hostPorts: [{ host: 8080, container: 80, protocol: "tcp" as const, bindAddress: "127.0.0.1" }],
  },
  configSchema: {
    type: "object",
    properties: { token: { type: "string", "x-openmapx-secret": true } },
  },
};
// Hand-derived from the service fixture: base 5 - one host port - deployment variables.
export const extensionRatingFixture: AdminExtensionSecurityRating = {
  score: 2,
  grants: [],
  hostPorts: 1,
  secretCount: 1,
  deploymentVariables: ["SYNTHETIC_LABEL"],
  factorDetails: [
    { code: "ports", delta: -1, params: { count: "1" } },
    { code: "variables", delta: -2, params: { names: "SYNTHETIC_LABEL" } },
  ],
  factors: ["Published host ports: 1 (-1)", "Deployment variables: SYNTHETIC_LABEL (-2)"],
};
export const extensionInstalledFixture = {
  id: extensionCatalogFixture.id,
  name: extensionCatalogFixture.name,
  sourceTrust: "community" as const,
  installedVersion: "1.0.0",
  sourceUrl: null,
  installedAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-02-01T00:00:00Z"),
  components: [
    { kind: "service" as const, componentId: "synthetic" },
    { kind: "integration" as const, componentId: "synthetic" },
  ],
  enabled: true,
  manifest: { privateDatabaseField: true },
};
export const extensionSourcesFixture = [
  { url: "https://example.test/default", label: "Default", isDefault: true },
  { url: " https://example.test/custom ", label: " Custom ", isDefault: false },
];
export const extensionPreviewFixture: AdminExtensionInstallPreview = {
  extension: { id: extensionCatalogFixture.id, name: extensionCatalogFixture.name, version: "2.0" },
  sourceTrust: "community",
  sourceUrl: null,
  changelog: null,
  code: { backend: true, web: false },
  integrations: [
    { id: "synthetic-integration", sha256: "b".repeat(64), backend: true, web: false },
  ],
  services: [
    {
      id: "synthetic",
      name: "Synthetic service",
      version: "1.0",
      optional: false,
      repositoryCommit: "a".repeat(40),
      imageDigest: `sha256:${"d".repeat(64)}`,
      grants: [],
      hostPorts: [
        { host: 8080, container: 80, protocol: "tcp", bindAddress: "127.0.0.1" },
        { host: 5353, container: 53, protocol: "udp", bindAddress: "::1" },
      ],
      securityRating: {
        score: 3,
        grants: [],
        hostPorts: 2,
        secretCount: 1,
        deploymentVariables: ["SYNTHETIC_LABEL"],
        factors: ["Synthetic factor"],
      },
    },
    {
      id: "second",
      name: "Second service",
      version: "2",
      optional: true,
      repositoryCommit: "c".repeat(40),
      imageDigest: `sha256:${"e".repeat(64)}`,
      grants: [{ id: "gpu", kind: "gpu", risk: "elevated" }],
      hostPorts: [],
      securityRating: {
        score: 7,
        grants: [],
        hostPorts: 0,
        secretCount: 0,
        deploymentVariables: [],
        factors: ["+1 no host ports published (inter-container only)"],
      },
    },
  ],
  databaseRoles: [],
  missingHostPaths: [],
  providedCapabilities: [],
  settings: [
    {
      key: "instanceId",
      secret: false,
      generated: false,
      required: true,
      hasValue: false,
      targets: [{ component: "service:synthetic", key: "INSTANCE_ID" }],
    },
    {
      key: "relayToken",
      secret: true,
      generated: false,
      required: false,
      hasValue: false,
      targets: [{ component: "integration:synthetic-integration", key: "token" }],
    },
  ],
  changes: null,
  warnings: [],
  problems: [],
  confirmation: "b".repeat(64),
};

// Independent method/path/operation inventory: never derive expectations from the registry.
export const extensionOperationInventory = [
  ["GET", "/catalog", "listAdminExtensionCatalog", 200],
  ["GET", "/catalog/:id", "getAdminExtensionCatalogEntry", 200],
  ["GET", "/installed", "listAdminInstalledExtensions", 200],
  ["POST", "/install-preview", "previewAdminExtensionInstall", 200],
  ["POST", "/install", "installAdminExtension", 202],
  ["POST", "/:id/update", "updateAdminExtension", 202],
  ["DELETE", "/:id", "removeAdminExtension", 202],
  ["GET", "/sources", "listAdminExtensionSources", 200],
  ["POST", "/sources", "addAdminExtensionSource", 200],
  ["DELETE", "/sources", "removeAdminExtensionSource", 200],
  ["GET", "/:id/settings", "getAdminExtensionSettings", 200],
  ["PUT", "/:id/settings", "updateAdminExtensionSettings", 202],
  ["POST", "/refresh-catalog", "refreshAdminExtensionCatalog", 200],
  ["POST", "/:id/enable", "enableAdminExtension", 202],
  ["POST", "/:id/disable", "disableAdminExtension", 202],
  ["POST", "/:id/purge", "purgeAdminExtension", 202],
  ["GET", "/retained", "listAdminRetainedExtensions", 200],
  ["PUT", "/:id/prereleases", "setAdminExtensionPrereleases", 200],
] as const;
