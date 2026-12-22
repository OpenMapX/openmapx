import { setOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Public legal reads must work independently of administration route setup.
vi.mock("../admin-settings.js", () => {
  throw new Error("Public legal settings must not load the admin route");
});
vi.mock("../../services/app-logger.js", () => ({
  // The process logger, reached through the secrets service, mirrors into this stream.
  appLogger: { add: vi.fn(), createPinoStream: () => ({ write: () => true }) },
}));

vi.mock("../../integration-host", () => ({ getAllIntegrations: () => [] }));
const height = vi.hoisted(() => vi.fn((): { managed: boolean; url: string } | null => null));
vi.mock("../../utils/valhalla-endpoint", () => ({ valhallaEndpoint: height }));
vi.mock("../../utils/map-settings", () => ({
  loadMapSettings: async () => ({
    onlineVectors: true,
    imagery: { available: true, endpoint: "maptiler" },
    maptilerApiKey: "secret",
  }),
}));
const runtime = {
  policyReady: true,
  recipients: [],
  disabledNotices: [],
  openFreeMap: true,
  mapTiler: true,
};
let selectResolveWith: unknown[] = [];
const mockDbSelect = vi.fn();
function makeSelectChain() {
  return {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    // biome-ignore lint/suspicious/noThenProperty: drizzle builders are thenable; stub must mirror that.
    then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
      return Promise.resolve(selectResolveWith).then(onFulfilled, onRejected);
    },
  };
}
mockDbSelect.mockImplementation(() => makeSelectChain());
vi.mock("../../db/index.js", () => ({ db: { select: (...a: unknown[]) => mockDbSelect(...a) } }));
vi.mock("../../db", () => ({ db: { select: (...a: unknown[]) => mockDbSelect(...a) } }));
vi.mock("../../db/schema.js", () => ({
  systemSetting: {
    key: "key",
    value: "value",
    updatedAt: "updatedAt",
    updatedByUserId: "updatedByUserId",
  },
  systemSecret: { key: "key" },
}));
vi.mock("../../db/schema", () => ({
  systemSetting: {
    key: "key",
    value: "value",
    updatedAt: "updatedAt",
    updatedByUserId: "updatedByUserId",
  },
  systemSecret: { key: "key" },
}));

// Retention comes from the host snapshot. Encryption also needs a cached inventory.
const hostStatus = vi.hoisted(() => vi.fn());
vi.mock("../../services/admin-ops", () => ({ hostStatus }));
const readBackupInventoryPages = vi.hoisted(() => vi.fn());
vi.mock("../../services/backup-inventory", () => ({ readBackupInventoryPages }));

// The off-host target: none unless a test names one.
const offHostTarget = vi.hoisted(() => ({ label: null as string | null }));
vi.mock("../../services/backup-targets/registry", () => ({
  activeBackupTarget: () =>
    offHostTarget.label === null
      ? null
      : { id: "backup-target-s3", provider: { label: () => offHostTarget.label } },
}));

// The last listing of the target's copies: whether each copy is encrypted.
const targetListing = vi.hoisted(() => ({
  copies: null as boolean[] | null,
  unreadable: [] as string[],
  hasUnverifiedPayload: false,
}));
vi.mock("../../services/backup-targets/listing", () => ({
  lastTargetListing: (instanceId: string) =>
    instanceId !== "11111111-1111-4111-8111-111111111111" || targetListing.copies === null
      ? null
      : {
          hasUnverifiedPayload: targetListing.hasUnverifiedPayload,
          unreadable: targetListing.unreadable,
          sidecars: targetListing.copies.map((encrypted) => ({ payload: { encrypted } })),
        },
}));

let app: FastifyInstance;
let invalidateBackupInventory: () => void;
let readBackupInventory: typeof import("../../services/backup-status").readBackupInventory;

beforeAll(async () => {
  ({ invalidateBackupInventory, readBackupInventory } = await import(
    "../../services/backup-status.js"
  ));
  const { legalConfigRoute } = await import("../legal-config.js");
  app = Fastify({ logger: false });
  await app.register(legalConfigRoute);
  await app.ready();
});

afterAll(() => app?.close());

beforeEach(() => {
  selectResolveWith = [];
  offHostTarget.label = null;
  targetListing.copies = null;
  invalidateBackupInventory();
  hostStatus.mockReturnValue(null);
  readBackupInventoryPages.mockRejectedValue(new Error("store unavailable"));
  for (const key of [
    "LEGAL_DPO_CONTACT",
    "LEGAL_PRIVACY_DETAILS_EN",
    "LEGAL_PRIVACY_DETAILS_DE",
    "LEGAL_CONTROLLER_NAME",
    "LEGAL_CONTROLLER_STREET",
    "LEGAL_CONTROLLER_POSTAL_CODE",
    "LEGAL_CONTROLLER_CITY",
    "LEGAL_CONTROLLER_COUNTRY",
    "LEGAL_CONTROLLER_EMAIL",
    "LEGAL_CONTROLLER_PHONE",
    "LEGAL_HOSTING_PROVIDER",
    "LEGAL_HOSTING_LOCATIONS",
    "LEGAL_SUPERVISORY_AUTHORITY_NAME",
    "LEGAL_SUPERVISORY_AUTHORITY_URL",
    "LEGAL_DATA_REQUEST_EMAIL",
    "LEGAL_DEPLOYMENT_JURISDICTION",
    "LEGAL_PRIVACY_SOURCES",
    "RETENTION_SERVER_LOG_DAYS",
    "RETENTION_PRIVACY_CASE_DAYS",
    "RETENTION_AUDIT_LOG_DAYS",
    "RETENTION_ADMIN_JOB_DAYS",
    "RETENTION_BACKUP_DAYS",
  ])
    vi.stubEnv(key, undefined);
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("GET /legal-config", () => {
  it("reports separately configured elevation and query engines without private URLs", async () => {
    const url = "https://private.example.test/secret";
    vi.stubEnv("OVERPASS_URL", url);
    vi.stubEnv("OVERPASS_CONTROLLED_ENDPOINT", url);
    const state = {
      engines: [],
      selectionVerified: true,
      dispatch: vi.fn(),
      allowPublicOverpass: false,
    };
    try {
      setOsmQueryEngineState(state);
      height.mockReturnValueOnce({ managed: false, url });
      const selected = await app.inject({ method: "GET", url: "/legal-config" });
      expect(selected.json().runtime.controlledEngines).toEqual(["Overpass", "Valhalla"]);
      expect(selected.body).not.toContain("private.example");
      setOsmQueryEngineState({
        ...state,
        engines: [{ serviceId: "overpass", url: "http://local:1234" }],
      });
      height.mockReturnValueOnce({ managed: true, url });
      const managed = await app.inject({ method: "GET", url: "/legal-config" });
      expect(managed.json().runtime.controlledEngines).toBeUndefined();
    } finally {
      setOsmQueryEngineState(null);
    }
  });
  it("whitelists public details and never caches provider eligibility", async () => {
    vi.stubEnv("LEGAL_PRIVACY_DETAILS_EN", " Infrastructure in Norway ");
    vi.stubEnv("LEGAL_DPO_CONTACT", "contact@example.test");
    const res = await app.inject({ method: "GET", url: "/legal-config" });
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.json()).toMatchObject({
      dpoContact: "contact@example.test",
      privacyDetails: { en: "Infrastructure in Norway", de: "" },
      runtime,
    });
    expect(res.body).not.toContain("secret");
  });

  it("returns the defaults when nothing is configured", async () => {
    const res = await app.inject({ method: "GET", url: "/legal-config" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      runtime,
      dpoContact: "",
      privacyDetails: { en: "", de: "" },
      name: "",
      street: "",
      postalCode: "",
      city: "",
      country: "",
      email: "",
      phone: "",
      hostingProvider: "",
      hostingLocations: "",
      supervisoryAuthority: "",
      supervisoryAuthorityUrl: "",
      serverLogRetentionDays: 30,
      dataRequestEmail: "",
      dsarCaseRetentionDays: 1095,
      deploymentJurisdiction: "",
      privacySources: [],
      backupRetentionDays: 30,
      auditLogRetentionDays: 365,
      backupTarget: null,
    });
  });

  it("returns admin-database values when set and no env override", async () => {
    selectResolveWith = [
      { key: "legal.controller.name", value: "OpenMapX e.V." },
      { key: "legal.controller.street", value: "Map Street 1" },
      { key: "legal.controller.postalCode", value: "10115" },
      { key: "legal.controller.city", value: "Berlin" },
      { key: "legal.controller.country", value: "Germany" },
      { key: "legal.controller.email", value: "legal@example.test" },
      { key: "legal.controller.phone", value: "+49 30 123456" },
      { key: "legal.hosting.provider", value: "Hetzner Online GmbH" },
      { key: "legal.hosting.locations", value: "Germany, Finland" },
      { key: "legal.supervisoryAuthority.name", value: "BfDI" },
      { key: "legal.supervisoryAuthority.url", value: "https://www.bfdi.bund.de" },
      { key: "retention.serverLogDays", value: 14 },
      { key: "retention.privacyCaseDays", value: 400 },
      { key: "retention.auditLogDays", value: 730 },
    ];
    const res = await app.inject({ method: "GET", url: "/legal-config" });
    expect(res.json()).toEqual({
      runtime,
      dpoContact: "",
      privacyDetails: { en: "", de: "" },
      name: "OpenMapX e.V.",
      street: "Map Street 1",
      postalCode: "10115",
      city: "Berlin",
      country: "Germany",
      email: "legal@example.test",
      phone: "+49 30 123456",
      hostingProvider: "Hetzner Online GmbH",
      hostingLocations: "Germany, Finland",
      supervisoryAuthority: "BfDI",
      supervisoryAuthorityUrl: "https://www.bfdi.bund.de",
      serverLogRetentionDays: 14,
      dataRequestEmail: "legal@example.test",
      dsarCaseRetentionDays: 400,
      deploymentJurisdiction: "",
      privacySources: [],
      backupRetentionDays: 30,
      auditLogRetentionDays: 730,
      backupTarget: null,
    });
  });

  it("lets the env var take priority over the admin-database value", async () => {
    selectResolveWith = [{ key: "legal.hosting.provider", value: "Hetzner Online GmbH" }];
    vi.stubEnv("LEGAL_HOSTING_PROVIDER", "OVHcloud");
    const res = await app.inject({ method: "GET", url: "/legal-config" });
    expect(res.json().hostingProvider).toBe("OVHcloud");
  });

  it("lets controller env values take priority over persisted controller facts", async () => {
    selectResolveWith = [
      { key: "legal.controller.name", value: "Database Controller" },
      { key: "legal.controller.email", value: "database@example.test" },
    ];
    vi.stubEnv("LEGAL_CONTROLLER_NAME", "Environment Controller");
    vi.stubEnv("LEGAL_CONTROLLER_EMAIL", "environment@example.test");

    const res = await app.inject({ method: "GET", url: "/legal-config" });

    expect(res.json()).toMatchObject({
      name: "Environment Controller",
      email: "environment@example.test",
      dataRequestEmail: "environment@example.test",
    });
  });

  it("publishes a dedicated request contact when the general legal email is empty", async () => {
    selectResolveWith = [
      { key: "legal.controller.email", value: "" },
      { key: "legal.dataRequestEmail", value: "requests@example.test" },
    ];

    const res = await app.inject({ method: "GET", url: "/legal-config" });

    expect(res.json()).toMatchObject({
      email: "",
      dataRequestEmail: "requests@example.test",
    });
  });

  it("states nothing rather than an invalid env or database value", async () => {
    vi.stubEnv("LEGAL_CONTROLLER_STREET", "Env Street\nInjected");
    let res = await app.inject({ method: "GET", url: "/legal-config" });
    expect(res.statusCode).toBe(500);
    vi.stubEnv("LEGAL_CONTROLLER_STREET", undefined);
    selectResolveWith = [{ key: "legal.controller.street", value: "DB Street\nInjected" }];
    res = await app.inject({ method: "GET", url: "/legal-config" });
    expect(res.statusCode).toBe(500);
    selectResolveWith = [{ key: "retention.serverLogDays", value: -5 }];
    res = await app.inject({ method: "GET", url: "/legal-config" });
    expect(res.statusCode).toBe(500);
  });

  it("treats a blank env var as unset and falls back to the database value", async () => {
    selectResolveWith = [{ key: "legal.hosting.provider", value: "Hetzner Online GmbH" }];
    vi.stubEnv("LEGAL_HOSTING_PROVIDER", "");
    const res = await app.inject({ method: "GET", url: "/legal-config" });
    expect(res.json().hostingProvider).toBe("Hetzner Online GmbH");
  });

  it("lets the supervisory-authority env var win over the database value", async () => {
    selectResolveWith = [{ key: "legal.supervisoryAuthority.name", value: "DB Authority" }];
    vi.stubEnv("LEGAL_SUPERVISORY_AUTHORITY_NAME", "Env Authority");
    const res = await app.inject({ method: "GET", url: "/legal-config" });
    expect(res.json().supervisoryAuthority).toBe("Env Authority");
  });

  it("publishes the retention periods the environment sets", async () => {
    vi.stubEnv("RETENTION_SERVER_LOG_DAYS", "7");
    vi.stubEnv("RETENTION_BACKUP_DAYS", "14");
    vi.stubEnv("RETENTION_AUDIT_LOG_DAYS", "730");
    vi.stubEnv("RETENTION_PRIVACY_CASE_DAYS", "60");
    const res = await app.inject({ method: "GET", url: "/legal-config" });
    expect(res.json()).toMatchObject({
      serverLogRetentionDays: 7,
      backupRetentionDays: 14,
      auditLogRetentionDays: 730,
      dsarCaseRetentionDays: 60,
    });
  });

  it("prefers the retention observed by the host over the environment default", async () => {
    hostStatus.mockReturnValue({ at: Date.now(), backup: { retentionDays: 60 } });
    vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
    const body = (await app.inject({ method: "GET", url: "/legal-config" })).json();
    expect(body.backupRetentionDays).toBe(60);
  });

  it("uses the host configuration when the snapshot is unavailable", async () => {
    vi.stubEnv("RETENTION_BACKUP_DAYS", "7");
    selectResolveWith = [
      {
        key: "platform.configuration",
        value: { version: 1, backupRetentionDays: { source: "database", value: 45 } },
      },
    ];
    const body = (await app.inject({ method: "GET", url: "/legal-config" })).json();
    expect(body.backupRetentionDays).toBe(7);
  });

  it("names the enabled off-host target and whether its copies are encrypted", async () => {
    offHostTarget.label = "S3 (Example Storage)";
    hostStatus.mockReturnValue({ at: Date.now(), backup: { retentionDays: 30 } });
    let body = (await app.inject({ method: "GET", url: "/legal-config" })).json();
    expect(body.backupTarget).toEqual({ label: "S3 (Example Storage)", encrypted: null });

    invalidateBackupInventory();
    const inventory = {
      backups: [],
      warningCount: 0,
      importLeftovers: [],
      lastPrune: null,
      retentionDays: 30,
      verifying: false,
      instanceId: null,
      recipients: ["age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"],
    };
    readBackupInventoryPages.mockResolvedValue(inventory);
    await readBackupInventory();
    targetListing.copies = [true, true];
    body = (await app.inject({ method: "GET", url: "/legal-config" })).json();
    expect(body.backupTarget.encrypted).toBeNull();
    invalidateBackupInventory();
    readBackupInventoryPages.mockResolvedValue({
      ...inventory,
      instanceId: "11111111-1111-4111-8111-111111111111",
    });
    await readBackupInventory();
    body = (await app.inject({ method: "GET", url: "/legal-config" })).json();
    expect(body.backupTarget).toEqual({ label: "S3 (Example Storage)", encrypted: true });

    targetListing.hasUnverifiedPayload = true;
    body = (await app.inject({ method: "GET", url: "/legal-config" })).json();
    expect(body.backupTarget.encrypted).toBeNull();
    targetListing.hasUnverifiedPayload = false;
    targetListing.unreadable = ["plaintext or incomplete pair"];
    body = (await app.inject({ method: "GET", url: "/legal-config" })).json();
    expect(body.backupTarget.encrypted).toBeNull();
    targetListing.unreadable = [];
    targetListing.copies = [];
    body = (await app.inject({ method: "GET", url: "/legal-config" })).json();
    expect(body.backupTarget.encrypted).toBeNull();

    // Mixed or missing evidence leaves encryption unstated.
    targetListing.copies = [true, false];
    body = (await app.inject({ method: "GET", url: "/legal-config" })).json();
    expect(body.backupTarget).toEqual({ label: "S3 (Example Storage)", encrypted: null });
    targetListing.copies = null;
    body = (await app.inject({ method: "GET", url: "/legal-config" })).json();
    expect(body.backupTarget).toEqual({ label: "S3 (Example Storage)", encrypted: null });

    invalidateBackupInventory();
    readBackupInventoryPages.mockResolvedValue({
      backups: [],
      warningCount: 0,
      importLeftovers: [],
      lastPrune: null,
      retentionDays: 30,
      verifying: false,
      instanceId: null,
      recipients: [],
    });
    await readBackupInventory();
    body = (await app.inject({ method: "GET", url: "/legal-config" })).json();
    expect(body.backupTarget).toEqual({ label: "S3 (Example Storage)", encrypted: null });

    // The public route cannot refresh the cache itself.
    invalidateBackupInventory();
    targetListing.copies = [true];
    readBackupInventoryPages.mockClear();
    body = (await app.inject({ method: "GET", url: "/legal-config" })).json();
    expect(readBackupInventoryPages).not.toHaveBeenCalled();
    expect(body.backupTarget).toEqual({ label: "S3 (Example Storage)", encrypted: null });
  });

  it("does not scan the backup store for repeated public requests", async () => {
    await app.inject({ method: "GET", url: "/legal-config" });
    const res = await app.inject({ method: "GET", url: "/legal-config" });
    expect(res.json().backupRetentionDays).toBe(30);
    expect(readBackupInventoryPages).not.toHaveBeenCalled();
  });
});
