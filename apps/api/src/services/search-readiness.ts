import { fetchJson } from "@openmapx/core/http/fetchJson";
import { setPhotonServices } from "@openmapx/integration-framework";
import { z } from "zod";

// Only the verified, built-in service URLs from the applied registry enter here.
// A requested download or a previously loaded shard is not evidence of coverage.
type Engines = { photon: string | null; tachyon: string | null };
let active: Engines | undefined;
let checking: Promise<void> | undefined;
let expires = 0;

const VALID_MS = 15_000;
/** Requests this close to the expiry start the next check without waiting for it. */
const RENEW_BEFORE_MS = 7_500;

export function selectSearchEngines(engines: Engines, verified: boolean) {
  active = verified ? engines : undefined;
  checking = undefined;
  expires = 0;
  setPhotonServices({ ...(active ?? { photon: null, tachyon: null }), ready: {}, validUntilMs: 0 });
}

const health = z.object({
  ready: z.literal(true),
  index: z.object({
    shards: z
      .array(
        z.object({
          cc: z.string().regex(/^(?:[a-z]{2}|world)$/),
          data: z.union([z.iso.date(), z.literal("")]),
        }),
      )
      .min(1)
      .max(677),
  }),
});

function probe(url: string) {
  return fetchJson<{ features?: unknown }>(url, {
    init: { redirect: "error" },
    timeoutMs: 1500,
    maxBytes: 128 * 1024,
    nullOnError: true,
  });
}

export async function refreshSearchReadiness() {
  const engines = active;
  if (!engines || (!engines.photon && !engines.tachyon)) return;
  if (Date.now() < expires - RENEW_BEFORE_MS) return;
  checking ??= (async () => {
    const [photon, tachyon] = await Promise.all([
      engines.photon && probe(engines.photon + "/api?q=test&limit=1"),
      engines.tachyon && probe(engines.tachyon + "/health"),
    ]);
    if (engines !== active) return;
    const shards = health.safeParse(tachyon).data?.index.shards;
    const codes = new Set(shards?.map(({ cc }) => cc));
    const valid = !!shards && codes.size === shards.length;
    expires = Date.now() + VALID_MS;
    setPhotonServices({
      ...engines,
      ready: { photon: !!photon && Array.isArray(photon.features), tachyon: valid },
      validUntilMs: expires,
      tachyonCoverage: valid
        ? {
            towns: codes.has("world"),
            countries: [...codes]
              .filter((code) => code !== "world")
              .map((code) => code.toUpperCase())
              .sort(),
          }
        : undefined,
    });
  })().finally(() => {
    if (engines === active) checking = undefined;
  });
  if (Date.now() < expires) checking.catch(() => {});
  else await checking;
}
