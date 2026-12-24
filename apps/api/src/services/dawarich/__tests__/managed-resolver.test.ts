import { assert, describe, expect, it, vi } from "vitest";
import {
  type ManagedDawarichResolverDependencies,
  ManagedDawarichServiceResolver,
} from "../managed-resolver.js";
import {
  DAWARICH_SOFTWARE_ID,
  MANAGED_REFERENCE_ID,
  type ManagedOAuthClient,
} from "../provisioning-contract.js";

function readyClient(overrides: Partial<ManagedOAuthClient> = {}): ManagedOAuthClient {
  return {
    client_id: "client-1",
    client_name: "OpenMapX Managed Dawarich",
    client_uri: "https://timeline.example.test",
    software_id: DAWARICH_SOFTWARE_ID,
    software_version: "1.25.0",
    reference_id: MANAGED_REFERENCE_ID,
    redirect_uris: ["https://timeline.example.test/users/auth/openid_connect/callback"],
    token_endpoint_auth_method: "client_secret_basic",
    grant_types: ["authorization_code"],
    response_types: ["code"],
    scope: "openid profile email",
    require_pkce: true,
    skip_consent: false,
    enable_end_session: false,
    disabled: false,
    application_type: "web",
    ...overrides,
  };
}

function readyConfig(origin = "https://timeline.example.test") {
  const hostname = new URL(origin).hostname;
  return {
    APPLICATION_HOSTS: hostname,
    APPLICATION_URL: origin,
    DOMAIN: hostname,
    APPLICATION_PROTOCOL: "https",
    REDIS_URL: "redis://openmapx-dawarich-redis:6379",
    DATABASE_HOST: "openmapx-dawarich-postgis",
    DATABASE_PORT: "5432",
    DATABASE_USERNAME: "postgres",
    DATABASE_NAME: "dawarich_production",
    TIME_ZONE: "UTC",
    OIDC_ISSUER: "https://example.test/api/auth",
    OIDC_CLIENT_ID: "client-1",
    OIDC_REDIRECT_URI: `${origin}/users/auth/openid_connect/callback`,
    OIDC_PROVIDER_NAME: "OpenMapX",
    OIDC_AUTO_REGISTER: "true",
    OIDC_PKCE_ENABLED: "true",
  };
}

function createHarness(
  options: {
    installed?: boolean;
    selected?: boolean;
    appConfig?: Record<string, unknown>;
    workerConfig?: Record<string, unknown>;
    healthOk?: boolean;
    oauthAuthority?: { issuer: string; clients: readonly ManagedOAuthClient[] };
  } = {},
) {
  let now = 1_000;
  const config = readyConfig();
  const fetchHealth = vi.fn(
    async (_url: string, _init: RequestInit): Promise<Pick<Response, "ok">> => ({
      ok: options.healthOk ?? true,
    }),
  );
  const dependencies: ManagedDawarichResolverDependencies = {
    getServices: async () =>
      ["dawarich-app", "dawarich-sidekiq", "dawarich-postgis", "dawarich-redis"].map((id) => ({
        id,
        enabled: true,
        status: "running" as const,
        health: "healthy" as const,
        drift: null,
      })),
    getRuntimeState: () => ({
      installed: options.installed ?? true,
      selected: options.selected ?? true,
      internalBaseUrl: "http://dawarich-app:3000",
    }),
    getConfig: vi.fn(async (serviceId) =>
      serviceId === "dawarich-app"
        ? (options.appConfig ?? config)
        : serviceId === "dawarich-sidekiq"
          ? (options.workerConfig ?? config)
          : { POSTGRES_USER: "postgres", POSTGRES_DB: "dawarich_production" },
    ),
    getOAuthAuthority: vi.fn(
      async () =>
        options.oauthAuthority ?? {
          issuer: "https://example.test/api/auth",
          clients: [readyClient()],
        },
    ),
    fetchHealth,
    now: () => now,
  };
  return { dependencies, fetchHealth, advance: (milliseconds: number) => (now += milliseconds) };
}

describe("ManagedDawarichServiceResolver", () => {
  it.each([
    { installed: false, selected: false },
    { installed: true, selected: false },
  ])("is unavailable without a complete selected bundle: %o", async (runtime) => {
    const harness = createHarness(runtime);
    const resolver = new ManagedDawarichServiceResolver(harness.dependencies);

    await expect(resolver.resolve()).resolves.toBeNull();
    expect(harness.fetchHealth).not.toHaveBeenCalled();
  });

  it("keeps public and internal origins separate and health-probes only the internal URL", async () => {
    const harness = createHarness();
    const resolver = new ManagedDawarichServiceResolver(harness.dependencies);

    await expect(resolver.resolve()).resolves.toEqual({
      internalBaseUrl: "http://dawarich-app:3000",
      publicOrigin: "https://timeline.example.test",
      provisioned: true,
      healthy: true,
    });
    expect(harness.fetchHealth).toHaveBeenCalledWith(
      "http://dawarich-app:3000/api/v1/health",
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        cache: "no-store",
      }),
    );
    const request = harness.fetchHealth.mock.calls[0]?.[1];
    expect(request?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.stringify(request)).not.toContain("timeline.example.test");
  });

  it.each([
    readyConfig("http://timeline.example.test"),
    readyConfig("https://timeline.example.test:444"),
    { ...readyConfig(), APPLICATION_URL: "https://timeline.example.test/path" },
    { ...readyConfig(), OIDC_CLIENT_ID: "" },
    { ...readyConfig(), OIDC_PKCE_ENABLED: "false" },
    { ...readyConfig(), TIME_ZONE: undefined },
  ])("marks invalid or incomplete operator config unprovisioned", async (appConfig) => {
    const harness = createHarness({ appConfig });
    const resolver = new ManagedDawarichServiceResolver(harness.dependencies);

    await expect(resolver.resolve()).resolves.toMatchObject({
      publicOrigin: "",
      provisioned: false,
      healthy: false,
    });
    expect(harness.fetchHealth).not.toHaveBeenCalled();
  });

  it.each([
    ["deleted", { issuer: "https://example.test/api/auth", clients: [] }],
    [
      "replaced",
      { issuer: "https://example.test/api/auth", clients: [readyClient({ client_id: "other" })] },
    ],
    [
      "duplicated",
      {
        issuer: "https://example.test/api/auth",
        clients: [readyClient(), readyClient({ client_id: "client-2" })],
      },
    ],
    [
      "security-drifted",
      {
        issuer: "https://example.test/api/auth",
        clients: [readyClient({ grant_types: ["authorization_code", "client_credentials"] })],
      },
    ],
    [
      "consent-skipping",
      { issuer: "https://example.test/api/auth", clients: [readyClient({ skip_consent: true })] },
    ],
    [
      "PKCE-disabled",
      { issuer: "https://example.test/api/auth", clients: [readyClient({ require_pkce: false })] },
    ],
    [
      "issued elsewhere",
      { issuer: "https://other.example.test/api/auth", clients: [readyClient()] },
    ],
  ] as const)("marks a %s Better Auth authority unprovisioned", async (_name, oauthAuthority) => {
    const harness = createHarness({ oauthAuthority });
    const resolver = new ManagedDawarichServiceResolver(harness.dependencies);

    await expect(resolver.resolve()).resolves.toMatchObject({
      publicOrigin: "",
      provisioned: false,
      healthy: false,
    });
    expect(harness.fetchHealth).not.toHaveBeenCalled();
  });

  it("keeps a client registered with an earlier Dawarich version", async () => {
    const harness = createHarness({
      oauthAuthority: {
        issuer: "https://example.test/api/auth",
        clients: [readyClient({ software_version: "1.19.0" })],
      },
    });
    const resolver = new ManagedDawarichServiceResolver(harness.dependencies);

    await expect(resolver.resolve()).resolves.toMatchObject({ provisioned: true, healthy: true });
  });

  it.each([
    null,
    { enabled: false },
    { status: "not-running" },
    { health: "unhealthy" },
    { health: "unknown" },
  ] as const)("fails closed for a missing or unavailable bundle member (%j)", async (change) => {
    const harness = createHarness();
    const [app, ...others] = await harness.dependencies.getServices();
    assert.isDefined(app);
    harness.dependencies.getServices = async () =>
      change ? [{ ...app, ...change }, ...others] : others;
    await expect(
      new ManagedDawarichServiceResolver(harness.dependencies).resolve(),
    ).resolves.toMatchObject({ provisioned: false, healthy: false });
    expect(harness.fetchHealth).not.toHaveBeenCalled();
  });

  it("caches only the health result for no more than fifteen seconds", async () => {
    const harness = createHarness();
    const resolver = new ManagedDawarichServiceResolver(harness.dependencies, 15_000);

    await resolver.resolve();
    harness.advance(14_999);
    await resolver.resolve();
    expect(harness.fetchHealth).toHaveBeenCalledTimes(1);

    harness.advance(1);
    await resolver.resolve();
    expect(harness.fetchHealth).toHaveBeenCalledTimes(2);
  });

  it("treats health failures as unhealthy without leaking or throwing", async () => {
    const harness = createHarness();
    harness.fetchHealth.mockRejectedValueOnce(new Error("sensitive upstream failure"));
    const resolver = new ManagedDawarichServiceResolver(harness.dependencies);

    await expect(resolver.resolve()).resolves.toMatchObject({ provisioned: true, healthy: false });
  });
});
