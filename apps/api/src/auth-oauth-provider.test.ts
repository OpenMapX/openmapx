import { readFileSync } from "node:fs";
import { getTableColumns } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const BETTER_AUTH_VERSION = "1.7.31";
const ORIGINAL_SECRET = process.env.BETTER_AUTH_SECRET;

function policyIdentity(id: string, role: string) {
  const createdAt = new Date("2026-01-01T00:00:00.000Z");
  return {
    user: {
      id,
      role,
      name: id,
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt,
      updatedAt: createdAt,
    },
    session: {
      id: `session-${id}`,
      userId: id,
      token: `fixture-${id}`,
      createdAt,
      updatedAt: createdAt,
      expiresAt: new Date("2026-01-02T00:00:00.000Z"),
    },
  };
}

beforeAll(() => {
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-at-least-thirty-two-characters");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        issuer: "https://www.openstreetmap.org",
        authorization_endpoint: "https://www.openstreetmap.org/oauth2/authorize",
        token_endpoint: "https://www.openstreetmap.org/oauth2/token",
        userinfo_endpoint: "https://api.openstreetmap.org/api/0.6/user/details.json",
        jwks_uri: "https://www.openstreetmap.org/oauth2/jwks",
        id_token_signing_alg_values_supported: ["RS256"],
      }),
    ),
  );
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (ORIGINAL_SECRET !== undefined) process.env.BETTER_AUTH_SECRET = ORIGINAL_SECRET;
});

describe("managed OAuth provider policy", () => {
  it(`pins every runtime Better Auth package and the schema CLI to ${BETTER_AUTH_VERSION}`, () => {
    const apiManifest = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { dependencies: Record<string, string>; scripts: Record<string, string> };
    const webManifest = JSON.parse(
      readFileSync(new URL("../../web/package.json", import.meta.url), "utf8"),
    ) as { dependencies: Record<string, string> };
    const coreManifest = JSON.parse(
      readFileSync(new URL("../../../packages/core/package.json", import.meta.url), "utf8"),
    ) as { dependencies: Record<string, string> };
    const packageLock = readFileSync(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8");
    const apiLock = packageLock.split("\n  apps/api:")[1]?.split("\n  apps/web:")[0] ?? "";
    const webLock = packageLock.split("\n  apps/web:")[1]?.split("\n  integrations/")[0] ?? "";
    const coreLock = packageLock.split("\n  packages/core:")[1]?.split("\n  packages/")[0] ?? "";
    const apiPackages = [
      "@better-auth/core",
      "@better-auth/i18n",
      "@better-auth/oauth-provider",
      "@better-auth/passkey",
      "better-auth",
    ];
    const corePackages = [
      "@better-auth/core",
      "@better-auth/oauth-provider",
      "@better-auth/passkey",
      "better-auth",
    ];
    const webPackages = ["@better-auth/core", "@better-auth/passkey", "better-auth"];

    for (const packageName of apiPackages) {
      expect(apiManifest.dependencies[packageName]).toBe(BETTER_AUTH_VERSION);
      const lockName = packageName.startsWith("@") ? `'${packageName}'` : packageName;
      expect(apiLock).toContain(`${lockName}:\n        specifier: ${BETTER_AUTH_VERSION}`);
    }
    for (const packageName of corePackages) {
      expect(coreManifest.dependencies[packageName]).toBe(BETTER_AUTH_VERSION);
      const lockName = packageName.startsWith("@") ? `'${packageName}'` : packageName;
      expect(coreLock).toContain(`${lockName}:\n        specifier: ${BETTER_AUTH_VERSION}`);
    }
    for (const packageName of webPackages) {
      expect(webManifest.dependencies[packageName]).toBe(BETTER_AUTH_VERSION);
      const lockName = packageName.startsWith("@") ? `'${packageName}'` : packageName;
      expect(webLock).toContain(`${lockName}:\n        specifier: ${BETTER_AUTH_VERSION}`);
    }
    expect(apiManifest.scripts["auth:generate"]).toContain(`auth@${BETTER_AUTH_VERSION} generate`);
    for (const importer of [apiLock, coreLock, webLock]) {
      expect(importer).not.toContain("specifier: 1.6.");
    }
  });

  it("uses Better Auth's restored account schema without the reverted issuer field", async () => {
    const { account } = await import("./db/schema");
    const columns = getTableColumns(account);
    const config = getTableConfig(account);

    expect(columns).not.toHaveProperty("issuer");
    expect(columns.providerId).toMatchObject({ notNull: true });
    expect(config.indexes.map((index) => index.config.name)).not.toContain(
      "account_issuer_accountId_uidx",
    );
  });

  it("exposes every provider table through the application Drizzle schema", async () => {
    const schema = await import("./db/schema");

    expect(Object.keys(schema)).toEqual(
      expect.arrayContaining([
        "jwks",
        "oauthClient",
        "oauthRefreshToken",
        "oauthAccessToken",
        "oauthConsent",
      ]),
    );
  });

  it("keeps the generated two-factor lockout columns", async () => {
    const { twoFactor } = await import("./db/schema");
    const columns = getTableColumns(twoFactor);

    expect(columns.verified).toMatchObject({ hasDefault: true, default: true, notNull: false });
    expect(columns.failedVerificationCount).toMatchObject({
      hasDefault: true,
      default: 0,
      notNull: false,
    });
    expect(columns.lockedUntil).toMatchObject({ hasDefault: false, notNull: false });
    expect(columns).toEqual(
      expect.objectContaining({
        id: expect.anything(),
        secret: expect.anything(),
        userId: expect.anything(),
      }),
    );
  });

  it("uses the fixed OpenMapX OIDC pages and first-party scopes", async () => {
    const { managedOAuthProviderOptions } = await import("./managed-oauth-provider");

    expect(managedOAuthProviderOptions).toMatchObject({
      loginPage: "/auth/oidc/sign-in",
      consentPage: "/auth/oidc/consent",
      scopes: ["openid", "profile", "email"],
      clientRegistrationDefaultScopes: ["openid", "profile", "email"],
    });
  });

  it("does not enable public registration, multiple audiences, or a trusted-client cache", async () => {
    const { managedOAuthProviderOptions } = await import("./managed-oauth-provider");

    expect(managedOAuthProviderOptions).not.toHaveProperty(
      "allowUnauthenticatedClientRegistration",
    );
    expect(managedOAuthProviderOptions).not.toHaveProperty("allowDynamicClientRegistration");
    expect(managedOAuthProviderOptions).not.toHaveProperty("cachedTrustedClients");
    expect(managedOAuthProviderOptions).not.toHaveProperty("disableJwtPlugin");
    expect(managedOAuthProviderOptions).not.toHaveProperty("storeClientSecret");
    // The provider exposes only its first-party resource configuration.
    expect(managedOAuthProviderOptions).not.toHaveProperty("validAudiences");
    expect(managedOAuthProviderOptions).not.toHaveProperty("customAccessTokenClaims");
  });

  it("assigns the managed-services reference only to authenticated administrators", async () => {
    const { managedOAuthProviderOptions } = await import("./managed-oauth-provider");
    const reference = managedOAuthProviderOptions.clientReference;

    await expect(Promise.resolve(reference(policyIdentity("admin", "admin")))).resolves.toBe(
      "openmapx-managed-services",
    );
    await expect(Promise.resolve(reference(policyIdentity("member", "user")))).resolves.toBe(
      undefined,
    );
    await expect(Promise.resolve(reference({}))).resolves.toBe(undefined);
  });

  it.each([
    ["federated", false],
    ["passkey", true],
  ] as const)(
    "checks %s assurance for two-factor administrators managing clients",
    async (method, allowed) => {
      const { managedOAuthProviderOptions } = await import("./managed-oauth-provider");
      const assurance = await import("./privacy/session-assurance");
      const { user, session } = policyIdentity("admin", "admin");
      const read = vi.spyOn(assurance, "getSessionAuthAssurance").mockResolvedValue({
        sessionId: session.id,
        userId: user.id,
        method,
        authenticatedAt: new Date(),
      });
      try {
        await expect(
          managedOAuthProviderOptions.clientPrivileges({
            headers: new Headers(),
            action: "update",
            user: { ...user, twoFactorEnabled: true },
            session,
          }),
        ).resolves.toBe(allowed);
      } finally {
        read.mockRestore();
      }
    },
  );

  it("denies every client action unless the current session is an administrator", async () => {
    const { managedOAuthProviderOptions } = await import("./managed-oauth-provider");
    const privileges = managedOAuthProviderOptions.clientPrivileges;
    const actions = ["create", "read", "update", "delete", "list", "rotate"] as const;

    for (const action of actions) {
      const base = { headers: new Headers(), action };
      await expect(
        privileges({
          ...base,
          ...policyIdentity("admin", "admin"),
        }),
      ).resolves.toBe(true);
      await expect(
        privileges({
          ...base,
          ...policyIdentity("member", "user"),
        }),
      ).resolves.toBe(false);
      await expect(privileges(base)).resolves.toBe(false);
    }
  });

  it("mounts the OAuth provider before the final custom-session projection", async () => {
    const { auth } = await import("./auth");
    const pluginIds = auth.options.plugins?.map((plugin) => plugin.id);

    expect(pluginIds).toContain("oauth-provider");
    expect(pluginIds).toContain("jwt");
    expect(pluginIds?.indexOf("jwt")).toBeLessThan(pluginIds?.indexOf("oauth-provider") ?? -1);
    expect(pluginIds?.at(-1)).toBe("custom-session");
    expect(pluginIds?.indexOf("oauth-provider")).toBeLessThan(
      pluginIds?.indexOf("custom-session") ?? -1,
    );
  });

  // The installed app signs in through `/mobile-auth` and a PKCE-bound code.
  // Expo's server plugin would add an authorization proxy and copy the session
  // cookie into redirects to any trusted custom scheme.
  it("serves no Expo authorization proxy and trusts only web origins", async () => {
    const { auth } = await import("./auth");
    const pluginIds = auth.options.plugins?.map((plugin) => plugin.id);

    expect(pluginIds).not.toContain("expo");
    expect(auth.api).not.toHaveProperty("expoAuthorizationProxy");
    expect(auth.options.trustedOrigins).not.toHaveLength(0);
    for (const origin of auth.options.trustedOrigins as string[]) {
      expect(new URL(origin).origin).toBe(origin);
      expect(["http:", "https:"]).toContain(new URL(origin).protocol);
    }
  });

  it.each([
    ["42@osm.invalid", 0],
    ["person@example.test", 1],
  ])("sends %s %i confirmation mails after a sign-up", async (email, count) => {
    const { auth } = await import("./auth");
    const mail = await import("./utils/email");
    const send = vi.spyOn(mail, "sendAuthMail").mockResolvedValue();
    const { user } = policyIdentity("member", "user");
    await auth.options.emailVerification?.sendVerificationEmail?.(
      { user: { ...user, email }, url: "https://maps.example.test/confirm", token: "fixture" },
      undefined,
    );
    expect(send).toHaveBeenCalledTimes(count);
    send.mockRestore();
  });
});
