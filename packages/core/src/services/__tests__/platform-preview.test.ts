import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assert, describe, expect, it } from "vitest";
import { adminPlatformPreviewSchema } from "../../api/contracts/service-admin/platform";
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
  it("previews an explicit protected resource reconciliation without inventing a global setting change", () => {
    const base = { ...input(), changes: { version: 1 as const } };
    const preview = buildPlatformConfigurationPreview({
      ...base,
      reconcileServiceIds: ["ops-agent"],
    });
    expect(preview.affectedServiceIds).toEqual(["ops-agent"]);
    expect(preview.configuration).toEqual({ version: 1 });
    expect(preview.oldOrigin).toBe(preview.newOrigin);
    expect(preview.requiredConfirmation.domain).toBe(false);
    expect(preview.previewFingerprint).not.toBe(
      buildPlatformConfigurationPreview(base).previewFingerprint,
    );
    expect(() =>
      buildPlatformConfigurationPreview({ ...base, reconcileServiceIds: ["data-manager"] }),
    ).toThrow();
    expect(() =>
      buildPlatformConfigurationPreview({
        ...base,
        services: services.map((service) => ({ ...service, enabled: false })),
        reconcileServiceIds: ["ops-agent"],
      }),
    ).toThrow();
  });
  it("freezes a separate checked-release selection and only enabled release targets", () => {
    const base = { ...input(), changes: { version: 1 as const } };
    const release = { releaseId: "checked-release-01", manifestDigest: "b".repeat(64) };
    const request = { ...base, release };
    const preview = buildPlatformConfigurationPreview(request);
    expect(preview).toHaveProperty("release", release);
    expect(preview.affectedServiceIds).toEqual(["api", "data-manager", "ops-agent", "web"]);
    expect(preview.requiredConfirmation.domain).toBe(false);
    expect(preview.previewFingerprint).not.toBe(
      buildPlatformConfigurationPreview(base).previewFingerprint,
    );
    expect(
      buildPlatformConfigurationPreview({
        ...request,
        release: { ...release, releaseId: "checked-release-02" },
      }).previewFingerprint,
    ).not.toBe(preview.previewFingerprint);
    expect(() => buildPlatformConfigurationPreview({ ...input(), release })).toThrow();
    expect(() =>
      buildPlatformConfigurationPreview({ ...request, reconcileServiceIds: ["ops-agent"] }),
    ).toThrow();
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
  it("preserves unrelated adopted settings and derives actual release/retention consumers", () => {
    const preview = buildPlatformConfigurationPreview({
      ...input(),
      currentPlatform: {
        version: 1,
        acmeEmail: { source: "database", value: "saved@example.test" },
      },
      changes: { version: 1, backupRetentionDays: { source: "database", value: 60 } },
    });
    expect(preview.configuration.acmeEmail).toEqual({
      source: "database",
      value: "saved@example.test",
    });
    expect(preview.values.backupRetentionDays).toBe(60);
    expect(preview.requiredConfirmation.domain).toBe(false);
    expect(preview.affectedServiceIds).toEqual(["api", "ops-agent"]);
  });
  it("applies adopted backup recipients to the operations agent only when the list changes", () => {
    const recipients = [
      "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz",
      "age14g25eupeta6p0dk329dnvv9r0ayez2w78w49czy6w52vk2t2juzse76ye9",
    ];
    const changed = buildPlatformConfigurationPreview({
      ...input(),
      changes: { version: 1, backupRecipients: { source: "database", value: recipients } },
    });
    expect(changed.values.backupRecipients).toEqual(recipients);
    expect(changed.sources.backupRecipients).toBe("database");
    expect(changed.affectedServiceIds).toEqual(["ops-agent"]);
    const unchanged = buildPlatformConfigurationPreview({
      ...input(),
      env: { ...input().env, BACKUP_RECIPIENTS: recipients.join(",") },
      changes: { version: 1, backupRecipients: { source: "database", value: [...recipients] } },
    });
    expect(unchanged.affectedServiceIds).toEqual([]);
  });
  it("adopts only recipients this release can encrypt to, and keeps reading an unchanged list", () => {
    const classic = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";
    const hybrid = readFileSync(
      resolve(import.meta.dirname, "fixtures", "portable", "fixture-identity-pq.txt"),
      "utf8",
    ).match(/^# public key: (age1pq1\S+)$/m)?.[1] as string;
    const tag = "age1tag1qv5y6u5hhnssv26swkdtleqf9efh38wzuuxrz4nm5rz75re5t9l2xh5gndj";
    // The right form, but the checksum no longer matches.
    const badChecksum = `${classic.slice(0, -1)}${classic.at(-1) === "q" ? "p" : "q"}`;
    for (const [value, problem] of [
      [[badChecksum], "Backup recipients entry 1 is not a valid age public key"],
      [[classic, tag], "Backup recipients entry 2 is not a recipient this release can encrypt to"],
      [[hybrid, classic], "Backup recipients: Backup recipients mix post-quantum"],
    ] as const) {
      expect(() =>
        buildPlatformConfigurationPreview({
          ...input(),
          changes: { version: 1, backupRecipients: { source: "database", value: [...value] } },
        }),
      ).toThrow(
        expect.objectContaining({
          name: "BackupRecipientsRefusal",
          message: expect.stringContaining(problem),
        }),
      );
    }
    // A list a later release adopted stays readable while another field changes.
    const currentPlatform = {
      version: 1 as const,
      backupRecipients: { source: "database" as const, value: [tag, classic] },
    };
    const preview = buildPlatformConfigurationPreview({
      ...input(),
      currentPlatform,
      changes: { ...currentPlatform, backupRetentionDays: { source: "database", value: 14 } },
    });
    expect(preview.values.backupRecipients).toEqual([tag, classic]);
    expect(adminPlatformPreviewSchema.parse(preview)).toEqual(preview);
  });
  it("carries eight post-quantum hybrid recipients through the preview contract", () => {
    const hybrid = readFileSync(
      resolve(import.meta.dirname, "fixtures", "portable", "fixture-identity-pq.txt"),
      "utf8",
    ).match(/^# public key: (age1pq1\S+)$/m)?.[1] as string;
    const eight = Array.from({ length: 8 }, () => hybrid);
    const preview = buildPlatformConfigurationPreview({
      ...input(),
      changes: { version: 1, backupRecipients: { source: "database", value: eight } },
    });
    expect(adminPlatformPreviewSchema.parse(preview)).toEqual(preview);
    expect(preview.values.backupRecipients).toEqual(eight);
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
