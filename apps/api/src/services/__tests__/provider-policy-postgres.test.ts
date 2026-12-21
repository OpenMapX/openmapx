import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";
import {
  bindProviderAccess,
  providerSettingsPreview,
  refreshDataUsePolicy,
} from "../data-use-policy";
import {
  allowProviderRequest,
  enterProviderRequest,
  policyChanged,
  providerNamespace,
  revalidateProviderAccess,
} from "../provider-access";

const state = vi.hoisted(() => ({
  db: undefined as Awaited<ReturnType<typeof createMigratedPostgresFixture>>["db"] | undefined,
  owner: {
    id: "weather-openweathermap",
    enabled: true,
    config: { apiKey: "first" },
    manifest: {
      version: "1",
      dataSources: [
        { sourceId: "openweathermap", commercialUse: "yes", url: "https://openweathermap.org" },
      ],
    },
  },
}));
vi.mock("../../db", () => ({
  get db() {
    return state.db;
  },
}));
vi.mock("../../integration-host", () => ({ getAllIntegrations: () => [state.owner] }));

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "provider admission across database writers",
  () => {
    let fixture: Awaited<ReturnType<typeof createMigratedPostgresFixture>>;
    let unbind: () => void;
    beforeAll(async () => {
      fixture = await createMigratedPostgresFixture();
      state.db = fixture.db;
      vi.stubEnv("DATA_USE_APPROVED_SOURCES", "");
      vi.stubEnv("DATA_USE_LOCAL_QUERIES_ONLY", "");
      unbind = bindProviderAccess();
    }, 90000);
    afterAll(async () => {
      unbind?.();
      vi.unstubAllEnvs();
      await fixture?.stop();
    }, 30000);
    it("drops pre-cutover requests when a separate writer bypasses notifications and invalidates account changes", async () => {
      const allow = () =>
        allowProviderRequest(
          state.owner.id,
          new URL("https://api.openweathermap.org/data/2.5/weather"),
          state.owner.manifest.dataSources,
          false,
        );
      await refreshDataUsePolicy();
      expect(allow()).toBe(false);
      const code = providerSettingsPreview({}).choices.find((c) => c.id === "openweathermap")?.code;
      if (!code) throw Error("missing provider choice");
      const sql = fixture.sql;
      await sql`insert into system_setting(key,value) values ('dataUse.approvedSources',to_jsonb(${code}::text)) on conflict(key) do update set value=excluded.value`;
      await refreshDataUsePolicy();
      expect(allow()).toBe(true);
      const warm = providerNamespace();
      await new Promise<void>((resolve, reject) =>
        enterProviderRequest(() => {
          void (async () => {
            await sql`insert into system_setting(key,value) values ('dataUse.localQueriesOnly','true') on conflict(key) do update set value=excluded.value`;
            await revalidateProviderAccess();
            expect(policyChanged()).toBe(true);
            expect(allow()).toBe(false);
            expect(providerNamespace()).toBe(warm);
          })().then(resolve, reject);
        }),
      );
      expect(providerNamespace()).not.toBe(warm);
      await sql`update system_setting set value='false' where key='dataUse.localQueriesOnly'`;
      state.owner.config.apiKey = "second";
      await refreshDataUsePolicy();
      expect(allow()).toBe(false);
      const review = providerSettingsPreview({ "dataUse.approvedSources": code });
      expect(review.approved).toEqual([]);
      expect(JSON.stringify(review)).not.toContain("second");
    });
  },
);
