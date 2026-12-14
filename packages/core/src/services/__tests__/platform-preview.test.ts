import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assert, describe, expect, it } from "vitest";
import {
  adminPlatformPreviewInputSchema,
  adminPlatformPreviewSchema,
} from "../../api/contracts/service-admin/platform";
import { renderServiceSnippet } from "../compose-renderer";
import { buildPlatformConfigurationPreview } from "../platform-preview";
import type { LoadedService } from "../types";

const services: LoadedService[] = [
  "api",
  "web",
  "traefik",
  "tileserver",
  "ops-agent",
  "data-manager",
  "redis",
].map((id) => ({
  manifest: JSON.parse(
    readFileSync(
      resolve(import.meta.dirname, "../../../../../services", id, "service.json"),
      "utf8",
    ),
  ),
  directory: "/synthetic/" + id,
  isBuiltIn: true,
  enabled: true,
}));
const input = () => ({
  actorId: "admin-a",
  previewId: "08be2da1-c0b5-46a8-a85e-aaedb03ff7bf",
  authPolicyRevision: "a".repeat(64),
  sourceRevision: "ef854296-a818-4cd6-a4be-c1e28be376ac",
  currentRevisionId: `cfg1_${"a".repeat(43)}`,
  expectedCurrentRevisionId: `cfg1_${"a".repeat(43)}`,
  env: { DOMAIN: "old.example.test", ACME_EMAIL: "host@example.test" },
  changes: {
    version: 1 as const,
    domain: { source: "database" as const, value: "new.example.test" },
  },
  services,
});
describe("platform configuration preview", () => {
  it("joins exact migration targets into one unchanged-platform handoff intent", () => {
    const base = { ...input(), changes: { version: 1 as const } },
      preview = buildPlatformConfigurationPreview({
        ...base,
        additionalServiceIds: ["redis", "data-manager"],
      });
    expect(preview.affectedServiceIds).toEqual(["data-manager", "redis"]);
    expect(preview.requiredConfirmation.domain).toBe(false);
    expect(preview.oldOrigin).toBe(preview.newOrigin);
    expect(preview.previewFingerprint).not.toBe(
      buildPlatformConfigurationPreview(base).previewFingerprint,
    );
    expect(() =>
      buildPlatformConfigurationPreview({ ...base, additionalServiceIds: ["unknown-service"] }),
    ).toThrow();
    expect(() =>
      buildPlatformConfigurationPreview({
        ...base,
        services: services.map((s) => ({ ...s, enabled: false })),
        additionalServiceIds: ["redis"],
      }),
    ).toThrow();
  });
  it("cannot select a protected service to recreate through platform settings", () => {
    const base = { ...input(), changes: { version: 1 as const } };
    const request = {
      expectedCurrentRevisionId: base.expectedCurrentRevisionId,
      changes: base.changes,
    };
    const forged = { ...base, reconcileServiceIds: ["ops-agent"] };
    expect(adminPlatformPreviewInputSchema.safeParse(request).success).toBe(true);
    expect(
      adminPlatformPreviewInputSchema.safeParse({ ...request, reconcileServiceIds: ["ops-agent"] })
        .success,
    ).toBe(false);
    const preview = buildPlatformConfigurationPreview(forged);
    expect(preview.affectedServiceIds).toEqual([]);
    expect(preview).not.toHaveProperty("reconcileServiceIds");
    expect(
      adminPlatformPreviewSchema.safeParse({ ...preview, reconcileServiceIds: ["ops-agent"] })
        .success,
    ).toBe(false);
  });
  it("shows exact public origin consumers and requires domain recovery confirmation", () => {
    const source = input();
    const preview = buildPlatformConfigurationPreview(source);
    expect(preview).toMatchObject({
      oldOrigin: "https://old.example.test",
      newOrigin: "https://new.example.test",
      requiredConfirmation: {
        domain: true,
        dnsTls: true,
        oauth: true,
        passkeys: true,
        alternateLogin: true,
      },
      originConsumers: {
        routingHost: "new.example.test",
        corsOrigin: "https://new.example.test",
        authUrl: "https://new.example.test",
        passkeyRpId: "new.example.test",
        passkeyOrigin: "https://new.example.test,openmapx://",
        webApiUrl: "https://new.example.test",
        tilesPublicUrl: "https://new.example.test/tiles/",
      },
    });
    expect(preview.affectedServiceIds).toEqual(["api", "tileserver", "traefik", "web"]);
    expect(source.env.DOMAIN).toBe("old.example.test");
  });
  it("binds preview identity, actor, policy, source and exact intent without including secrets", () => {
    const initial = buildPlatformConfigurationPreview(input());
    expect(buildPlatformConfigurationPreview(input()).previewFingerprint).toBe(
      initial.previewFingerprint,
    );
    for (const change of [
      { actorId: "admin-b" },
      { authPolicyRevision: "b".repeat(64) },
      { sourceRevision: "27142d4e-1db8-43b8-a4a4-becdfddbb368" },
      { previewId: "4ad04498-79fc-4fe5-b059-78c3440440da" },
    ])
      expect(
        buildPlatformConfigurationPreview({ ...input(), ...change }).previewFingerprint,
      ).not.toBe(initial.previewFingerprint);
    expect(
      JSON.stringify(
        buildPlatformConfigurationPreview({
          ...input(),
          env: { ...input().env, DATABASE_URL: "never-public" },
        }),
      ),
    ).not.toContain("never-public");
  });
  it("rejects stale revisions, unknown fields and invalid origins before a desired change", () => {
    expect(() =>
      buildPlatformConfigurationPreview({ ...input(), expectedCurrentRevisionId: null }),
    ).toThrow(/revision/i);
    expect(() =>
      buildPlatformConfigurationPreview({
        ...input(),
        changes: { ...input().changes, unknown: true },
      } as never),
    ).toThrow();
    expect(() =>
      buildPlatformConfigurationPreview({
        ...input(),
        changes: { version: 1, domain: { source: "database", value: "https://bad.example/path" } },
      }),
    ).toThrow();
  });
  it("preserves unrelated adopted settings and derives the consumers of the default region", () => {
    const preview = buildPlatformConfigurationPreview({
      ...input(),
      currentPlatform: {
        version: 1,
        acmeEmail: { source: "database", value: "saved@example.test" },
      },
      changes: { version: 1, defaultRegion: { source: "database", value: "europe/austria" } },
    });
    expect(preview.configuration.acmeEmail).toEqual({
      source: "database",
      value: "saved@example.test",
    });
    expect(preview.values.defaultRegion).toBe("europe/austria");
    expect(preview.requiredConfirmation.domain).toBe(false);
    expect(preview.affectedServiceIds).toEqual(["data-manager", "ops-agent"]);
  });
  it("keeps export keys out of preview data and the intent fingerprint", () => {
    const preview = buildPlatformConfigurationPreview(input());
    expect(adminPlatformPreviewSchema.parse(preview)).toEqual(preview);
    expect(preview.values).not.toHaveProperty("backupRecipients");
    expect(preview.sources).not.toHaveProperty("backupRecipients");
    expect(
      buildPlatformConfigurationPreview({
        ...input(),
        env: { ...input().env, BACKUP_RECIPIENTS: "malformed" },
      }),
    ).toEqual(preview);
  });
  it.each([
    { source: "host" },
    {
      source: "database",
      value: ["age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz"],
    },
  ])("rejects stale recipient settings in either side of a preview (%j)", (backupRecipients) => {
    const platform = { version: 1 as const, backupRecipients };
    expect(() => buildPlatformConfigurationPreview({ ...input(), changes: platform })).toThrow(
      /backupRecipients/,
    );
    expect(() =>
      buildPlatformConfigurationPreview({ ...input(), currentPlatform: platform }),
    ).toThrow(/backupRecipients/);
  });
  it("rejects retained previews with stale recipient configuration, values or sources independently", () => {
    const preview = buildPlatformConfigurationPreview(input());
    for (const change of [
      { configuration: { ...preview.configuration, backupRecipients: { source: "host" } } },
      { values: { ...preview.values, backupRecipients: [] } },
      { sources: { ...preview.sources, backupRecipients: "host" } },
    ])
      expect(adminPlatformPreviewSchema.safeParse({ ...preview, ...change }).success).toBe(false);
  });
  it("can explicitly return a field to host ownership without changing the host", () => {
    const preview = buildPlatformConfigurationPreview({
      ...input(),
      currentPlatform: {
        version: 1,
        domain: { source: "database", value: "previous.example.test" },
      },
      changes: { version: 1, domain: { source: "host" } },
    });
    expect(preview.newOrigin).toBe("https://old.example.test");
    expect(preview.sources.domain).toBe("host");
  });
});

it("materializes the adopted origin in every actual built-in origin consumer", () => {
  const preview = buildPlatformConfigurationPreview(input());
  const context = {
    domain: preview.values.domain,
    platform: preview.configuration,
    platformValues: preview.values,
    existsSync: () => true,
    allServices: services,
  };
  const byId = (id: string) => {
    const service = services.find((s) => s.manifest.id === id);
    assert.isDefined(service, id);
    return renderServiceSnippet(service, context);
  };
  expect(byId("api").environment).toMatchObject({
    DOMAIN: "new.example.test",
    CORS_ORIGIN: "https://new.example.test",
    BETTER_AUTH_URL: "https://new.example.test",
    PASSKEY_RP_ID: "new.example.test",
    PASSKEY_ORIGIN: "https://new.example.test,openmapx://",
  });
  expect(byId("web").environment?.NEXT_PUBLIC_API_URL).toBe("https://new.example.test");
  expect(byId("tileserver").command).toEqual([
    "--public_url",
    "https://new.example.test/tiles/",
    "--ignore-missing-files",
  ]);
});
