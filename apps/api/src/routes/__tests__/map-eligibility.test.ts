import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { approvalCode } from "../../services/provider-policy";
import { loadMapSettings } from "../../utils/map-settings.js";
import { mapterhornRoute } from "../mapterhorn.js";
import { maptilerRoute } from "../maptiler.js";
import { operatorImageryRoute } from "../operator-imagery.js";
import { tilesRoute } from "../tiles.js";

const settings = vi.hoisted(() => ({
  "dataUse.localQueriesOnly": false,
  "basemap.imagery": "off",
  "dataUse.approvedSources": "",
  "maptiler.satelliteProxyApproved": false,
}));
vi.mock("../../services/settings.js", () => ({
  resolveSettingValues: async () => settings,
  resolveSetting: async () => "test-key",
}));
const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  settings["dataUse.localQueriesOnly"] = false;
  settings["basemap.imagery"] = "off";
  settings["maptiler.satelliteProxyApproved"] = false;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it("refuses legacy URLs before dispatch or budget admission, even with credentials", async () => {
  const app = Fastify();
  const admit = vi.fn();
  vi.stubEnv("THUNDERFOREST_API_KEY", "test-key");
  await app.register(maptilerRoute, { budget: { admit } });
  await app.register(tilesRoute);
  await app.register(mapterhornRoute);
  for (const url of [
    "/maptiler/tiles/v3/tiles.json",
    "/maptiler/maps/bright-v2/style.json",
    "/maptiler/fonts/Noto/0-255.pbf",
    "/maptiler/tiles/satellite-v2/0/0/0.jpg",
    "/mapterhorn/tiles.json",
    "/mapterhorn/0/0/0.webp",
    "/tiles/cyclosm/0/0/0.png",
    "/tiles/cycling-routes/0/0/0.png",
  ]) {
    const res = await app.inject(url);
    expect(res.statusCode, url).toBe(503);
    expect(res.headers["cache-control"]).toBe("no-store");
  }
  expect(fetchMock).not.toHaveBeenCalled();
  expect(admit).not.toHaveBeenCalled();
  await app.close();
});

it("permits only the current signed-off product and drops a late response", async () => {
  const app = Fastify();
  settings["basemap.imagery"] = "maptiler";
  settings["maptiler.satelliteProxyApproved"] = true;
  settings["dataUse.approvedSources"] = approvalCode("maptiler-satellite", "test-key");
  await app.register(maptilerRoute, { budget: null });
  const { imagery } = await loadMapSettings();
  if (!imagery.available) throw new Error("Missing imagery");
  const revision = `?revision=${imagery.revision}`;
  for (const path of [
    "v3/tiles.json",
    "satellite-v2/21/0/0.jpg",
    "terrain-rgb-v2/0/0/0.webp",
    "satellite-v2/0/0/0.png",
  ]) {
    expect((await app.inject(`/maptiler/tiles/${path}${revision}`)).statusCode).toBe(503);
  }
  const url = `/maptiler/tiles/satellite-v2/0/0/0.jpg${revision}`;
  const response = () =>
    new Response(new Uint8Array([1]), { headers: { "Content-Type": "image/jpeg" } });
  fetchMock.mockImplementationOnce(response).mockImplementationOnce(() => {
    settings["dataUse.localQueriesOnly"] = true;
    return response();
  });
  const res = await app.inject(url);
  expect(res.statusCode).toBe(200);
  expect(res.headers["cache-control"]).toBe("no-store");
  expect((await app.inject(url)).statusCode).toBe(503);
  expect((await app.inject(url)).statusCode).toBe(503);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await app.close();
});

it("limits local XYZ to the configured immutable dataset and coverage", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "openmapx-imagery-"));
  const app = Fastify();
  try {
    settings["basemap.imagery"] = "operator";
    settings["dataUse.localQueriesOnly"] = true;
    const metadata = {
      id: "local-v1",
      credit: "Survey office",
      bounds: [1, 1, 25, 55],
      tileSize: 512,
      maxZoom: 2,
    };
    vi.stubEnv(
      "OPERATOR_IMAGERY",
      JSON.stringify({ ...metadata, url: "https://invalid.test/?key=secret" }),
    );
    expect((await loadMapSettings()).imagery.available).toBe(false);
    vi.stubEnv("OPERATOR_IMAGERY", JSON.stringify(metadata));
    const { imagery } = await loadMapSettings();
    if (!imagery.available) throw new Error("Missing imagery");
    await app.register(operatorImageryRoute, { root });
    const dir = join(root, metadata.id, "2", "2");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "1.webp"), "RIFF1234WEBP");
    await symlink(join(dir, "1.webp"), join(dir, "0.webp"));
    const url = `/tiles/imagery/${imagery.revision}`;
    const res = await app.inject(`${url}/2/2/1.webp`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(decodeURIComponent(String(res.headers["x-openmapx-contributors"]))).toContain(
      metadata.credit,
    );
    expect((await app.inject(`${url}/3/2/1.webp`)).statusCode).toBe(400);
    expect((await app.inject(`${url}/2/2/0.webp`)).statusCode).toBe(404);
    vi.stubEnv("OPERATOR_IMAGERY", JSON.stringify({ ...metadata, credit: "Updated notice" }));
    expect((await app.inject(`${url}/2/2/1.webp`)).statusCode).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
