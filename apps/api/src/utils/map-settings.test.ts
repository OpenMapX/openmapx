import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { systemSecret } from "../db/schema";
import { approvalCode, satelliteIdentity } from "../services/provider-policy";

const state = vi.hoisted(() => ({
  rows: [] as { key: string; value: unknown }[],
  secrets: [] as Record<string, unknown>[],
  secretReads: 0,
  reads: 0,
  fail: false,
}));
vi.mock("../db", () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => {
          if (state.fail) throw new Error("offline");
          if (table === systemSecret) {
            state.secretReads++;
            return state.secrets;
          }
          state.reads++;
          return state.rows;
        },
      }),
    }),
  },
}));

const { processLogger } = await import("../process-logger");
const { encrypt, secretAad } = await import("../services/secrets");
const { invalidateMapSettings, loadMapSettings, resolveSatelliteTileKey } = await import(
  "./map-settings"
);

const KEY = Buffer.alloc(32, 4).toString("base64url");
const storedKey = (value: string, key = "maptiler.apiKey") => ({
  key,
  ...encrypt(value, secretAad.systemSecret(key)),
});

beforeEach(() => {
  state.rows = [
    { key: "basemap.imagery", value: "maptiler" },
    { key: "maptiler.satelliteProxyApproved", value: true },
  ];
  vi.stubEnv("OPENMAPX_SECRETS_KEY", KEY);
  vi.stubEnv("OPENMAPX_SECRETS_KEY_FILE", undefined);
  vi.stubEnv("MAPTILER_API_KEY", undefined);
  vi.stubEnv("BASEMAP_PROVIDER", undefined);
});
afterEach(() => {
  state.rows = [];
  state.secrets = [];
  state.secretReads = 0;
  state.reads = 0;
  state.fail = false;
  invalidateMapSettings();
  vi.unstubAllEnvs();
});
function approve(key: string) {
  vi.stubEnv("DATA_USE_APPROVED_SOURCES", satelliteIdentity(key).approval);
}
describe("effective map settings", () => {
  it("uses environment credentials over admin credentials", async () => {
    state.secrets = [storedKey("db-key")];
    vi.stubEnv("MAPTILER_API_KEY", "env-key");
    approve("env-key");
    expect((await loadMapSettings()).maptilerApiKey).toBe("env-key");
  });
  it("treats whitespace credentials as absent", async () => {
    state.secrets = [storedKey("db-key")];
    vi.stubEnv("MAPTILER_API_KEY", "  ");
    approve("db-key");
    expect((await loadMapSettings()).maptilerApiKey).toBe("db-key");
  });
  it("keeps the map working without a stored key that cannot be decrypted, warning once", async () => {
    state.rows.push(
      { key: "basemap.provider", value: "openfreemap" },
      { key: "basemap.onlineApproved", value: true },
    );
    state.secrets = [{ ...storedKey("db-key"), key: "maptiler.apiKey", keyVersion: 2 }];
    const warn = vi.spyOn(processLogger, "warn").mockImplementation(() => undefined);
    try {
      expect(await loadMapSettings()).toMatchObject({
        hostedBasemapProvider: "openfreemap",
        maptilerApiKey: "",
      });
      invalidateMapSettings();
      await loadMapSettings();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
  it("decrypts nothing while MAPTILER_API_KEY overrides the stored key", async () => {
    state.secrets = [{ ...storedKey("db-key"), keyVersion: 2 }];
    vi.stubEnv("MAPTILER_API_KEY", "env-key");
    approve("env-key");
    expect((await loadMapSettings()).maptilerApiKey).toBe("env-key");
    expect(state.secretReads).toBe(0);
  });
  it("rejects a legacy receipt and keeps tile identity separate from admin approval", async () => {
    state.secrets = [storedKey("first")];
    vi.stubEnv("DATA_USE_APPROVED_SOURCES", approvalCode("maptiler-satellite", "first"));
    expect((await loadMapSettings()).imagery.available).toBe(false);
    const { approval, tileId } = satelliteIdentity("first");
    expect(approval).toMatch(/^maptiler-satellite\.v1-[0-9a-f]{32}$/);
    expect(approval).not.toContain(tileId);
    approve("first");
    const { imagery } = await loadMapSettings();
    if (!imagery.available) throw Error("missing approved imagery");
    expect(JSON.stringify(imagery)).not.toContain(approval);
    expect((await loadMapSettings()).imagery).toEqual(imagery);
    state.secrets = [storedKey("second")];
    approve("second");
    const rotated = await loadMapSettings();
    if (!rotated.imagery.available) throw Error("missing reapproved imagery");
    expect(rotated.imagery.revision).not.toBe(imagery.revision);
    const path = "tiles/satellite-v2/0/0/0.jpg";
    expect(await resolveSatelliteTileKey(path, imagery.revision)).toBe("");
    expect(await resolveSatelliteTileKey(path, rotated.imagery.revision)).toBe("second");
  });
  it("observes key rotation without waiting for invalidation", async () => {
    state.secrets = [storedKey("first")];
    approve("first");
    expect((await loadMapSettings()).maptilerApiKey).toBe("first");
    state.secrets = [storedKey("second")];
    expect((await loadMapSettings()).maptilerApiKey).toBe("");
    expect(state.reads).toBe(2);
    approve("second");
    invalidateMapSettings();
    expect((await loadMapSettings()).maptilerApiKey).toBe("second");
  });
  it("does not activate environment credentials when the database is unavailable", async () => {
    state.fail = true;
    vi.stubEnv("BASEMAP_PROVIDER", "openfreemap");
    vi.stubEnv("MAPTILER_API_KEY", "env-key");
    expect(await loadMapSettings()).toMatchObject({
      onlineVectors: false,
      maptilerApiKey: "",
    });
  });
});
