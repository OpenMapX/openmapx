import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  dataSourceToAttribution,
  type IntegrationContext,
  type RouteHandler,
} from "@openmapx/integration-framework";
import {
  snapshotContributors,
  withFeatureContributors,
} from "@openmapx/mobility-core/contributors";

const DATA_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "data",
  "timezones.simplified.json",
);

// Boundaries change roughly twice a year, so a week of browser caching costs
// nothing and the ETag collapses the revalidation to a 304.
const CACHE_CONTROL = "public, max-age=604800";

export function setup(ctx: IntegrationContext): void {
  // Snapshot the vendored dataset's exact receipt during setup so later
  // mutations to manifest metadata cannot drift, but defer reading, parsing,
  // and serializing the 1.2 MB boundary collection until the first request.
  const source = ctx.manifest.dataSources?.find(
    (source) => source.sourceId === "timezone-boundary-builder",
  );
  const contributors = snapshotContributors(source ? [dataSourceToAttribution(source)] : []);
  let cachedPayload: { raw: string; etag: string } | undefined;

  function getPayload(): { raw: string; etag: string } {
    if (cachedPayload === undefined) {
      const collection = JSON.parse(readFileSync(DATA_PATH, "utf8")) as GeoJSON.FeatureCollection;
      const raw = JSON.stringify({
        ...collection,
        features: collection.features.map((feature) =>
          withFeatureContributors(feature, contributors),
        ),
      });
      const etag = `"${createHash("sha256").update(raw).digest("hex").slice(0, 16)}"`;
      cachedPayload = { raw, etag };
    }
    return cachedPayload;
  }

  const timezones: RouteHandler = (req, reply) => {
    const { raw, etag } = getPayload();
    reply.header("ETag", etag);
    reply.header("Cache-Control", CACHE_CONTROL);

    if (req.headers["if-none-match"] === etag) {
      reply.status(304).send(undefined);
      return;
    }

    reply.type("application/json");
    reply.send(raw);
  };
  ctx.registerRoute("GET", "/timezones", timezones, { browserCache: true });
}
