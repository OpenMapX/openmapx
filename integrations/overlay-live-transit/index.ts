import type { BBox } from "@openmapx/core";
import {
  type HostIntegrationContext,
  parseViewportBounds,
  scalarQueries,
} from "@openmapx/integration-framework";
import { createLiveTransitOrchestrator } from "./orchestrator.js";

function parseBbox(query: Record<string, string>): BBox | null {
  const bounds = parseViewportBounds(query);
  if (!bounds) return null;
  const [west, south, east, north] = bounds;
  return south < north && west < east ? bounds : null;
}

function roundCoord(n: number): string {
  return (Math.round(n * 1000) / 1000).toFixed(3);
}

function bboxKey(bbox: BBox): string {
  return bbox.map(roundCoord).join(",");
}

export function setup(ctx: HostIntegrationContext): void {
  const orchestrator = createLiveTransitOrchestrator(ctx);

  ctx.registerRoute("GET", "/snapshot", async (req, reply) => {
    const bbox = parseBbox(scalarQueries(req.query));
    if (!bbox) {
      reply.status(400).send({ error: "Invalid bbox coordinates" });
      return;
    }

    const baseKey = `live-transit:${bboxKey(bbox)}`;
    const [vehicles, alerts] = await Promise.all([
      ctx.cache.withCache(`${baseKey}:vehicles`, 15, () => orchestrator.getVehicles(bbox)),
      // 15 s national snapshot + 30 s bbox + 15 s HTTP stays within 60 s.
      ctx.cache.withCache(`${baseKey}:alerts`, 30, () => orchestrator.getAlerts(bbox)),
    ]);

    reply.header("Cache-Control", "public, max-age=15, s-maxage=15");
    reply.send({ vehicles, alerts });
  });
}
