import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { MAX_RASTER_TILE_BYTES } from "@openmapx/core/server";
import { parseWebMercatorTileCoordinates } from "@openmapx/integration-framework/tile-proxy";
import {
  encodeRasterContributors,
  RASTER_CONTRIBUTORS_HEADER,
} from "@openmapx/mobility-core/raster-contributors";
import type { FastifyPluginAsync } from "fastify";
import { loadMapSettings } from "../utils/map-settings.js";
import { declareRouteAuth } from "../utils/route-auth.js";

type Params = { revision: string; z: string; x: string; y: string };

function intersects(
  { z, x, y }: { z: number; x: number; y: number },
  [west, south, east, north]: [number, number, number, number],
) {
  const size = 2 ** z;
  const lon = (column: number) => (column * 360) / size - 180;
  const lat = (row: number) =>
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * row) / size))) * 180) / Math.PI;
  return lon(x) < east && lon(x + 1) > west && lat(y) > south && lat(y + 1) < north;
}

// Only the immutable read-only operator mount is eligible. No redirects,
// configurable URL templates or outbound requests, even for sparse coverage.
async function readTile(path: string) {
  if ((await realpath(path)) !== path) return;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 12 || stat.size > MAX_RASTER_TILE_BYTES) return;
    const data = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(data);
    if (
      bytesRead === stat.size &&
      data.toString("latin1", 0, 4) === "RIFF" &&
      data.toString("latin1", 8, 12) === "WEBP"
    )
      return data;
    return undefined;
  } finally {
    await file.close();
  }
}

export const operatorImageryRoute: FastifyPluginAsync<{ root?: string }> = async (
  app,
  { root = "/var/lib/openmapx/imagery" },
) => {
  declareRouteAuth(app, "public");
  app.get<{ Params: Params }>("/tiles/imagery/:revision/:z/:x/:y.webp", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const unavailable = () =>
      reply.status(503).send({ error: "Imagery unavailable", code: "MAP_ASSET_UNAVAILABLE" });
    const { imagery } = await loadMapSettings();
    if (
      !imagery.available ||
      imagery.endpoint !== "operator" ||
      req.params.revision !== imagery.revision
    )
      return unavailable();
    const tile = parseWebMercatorTileCoordinates(
      req.params.z,
      req.params.x,
      req.params.y,
      imagery.maxZoom,
    );
    if (!tile)
      return reply.status(400).send({ error: "Invalid tile coordinates", code: "INVALID_TILE" });
    const missing = () =>
      reply.status(404).send({ error: "No imagery here", code: "TILE_NOT_FOUND" });
    if (!intersects(tile, imagery.bounds)) return missing();
    const path = join(root, imagery.id, String(tile.z), String(tile.x), `${tile.y}.webp`);
    const data = await readTile(path).catch(() => undefined);
    if (!data) return missing();
    const current = (await loadMapSettings()).imagery;
    if (
      !current.available ||
      current.endpoint !== "operator" ||
      current.revision !== imagery.revision
    )
      return unavailable();
    reply.header(
      RASTER_CONTRIBUTORS_HEADER,
      encodeRasterContributors([{ sourceId: `operator-${imagery.id}`, name: imagery.credit }]),
    );
    reply.header(
      "Access-Control-Expose-Headers",
      [reply.getHeader("Access-Control-Expose-Headers"), RASTER_CONTRIBUTORS_HEADER]
        .filter(Boolean)
        .join(", "),
    );
    return reply.type("image/webp").send(data);
  });
};
