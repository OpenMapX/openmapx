import { LRUCache } from "lru-cache";
import type { MobilityHttpTransport } from "./json-transport.js";

const CITY_NAME_TTL_MS = 24 * 60 * 60 * 1000;

export interface NominatimClient {
  clearCache(): void;
  reverseGeocodeCity(lat: number, lng: number, lang?: string): Promise<string | null>;
}

/** Resolve on each call, before consulting a prior instance's cache. */
export type NominatimEndpoint = () => {
  url: string;
  localGet?: MobilityHttpTransport["fetchJson"];
} | null;

export function createNominatimClient(options: {
  transport: MobilityHttpTransport;
  url?: string;
  resolveEndpoint?: NominatimEndpoint;
  /** Runtime updates availability and calls clearCache on each invalidation. */
  isCacheAvailable?: () => boolean;
}): NominatimClient {
  const configured = options.url?.trim();
  // Entry budget, rather than a memory-byte estimate.
  const cityNameCache = new LRUCache<string, { city: string | null; expiresAt: number }>({
    max: 4096,
    ttl: CITY_NAME_TTL_MS,
    updateAgeOnGet: false,
  });
  const isCacheAvailable = options.isCacheAvailable ?? (() => true);
  let generation = 0;

  return {
    clearCache() {
      generation++;
      cityNameCache.clear();
    },
    async reverseGeocodeCity(lat, lng, lang) {
      const endpoint = options.resolveEndpoint
        ? options.resolveEndpoint()
        : configured
          ? { url: configured }
          : null;
      if (!endpoint) return null;
      const { url: baseUrl, localGet } = endpoint;
      const base = URL.parse(baseUrl);
      if (
        !base ||
        !["http:", "https:"].includes(base.protocol) ||
        base.username ||
        base.password ||
        /(^|\.)nominatim\.(openstreetmap|osm)\.org\.*$/.test(base.hostname)
      )
        return null;
      const effectiveLang = lang ?? "en";
      const key = `${baseUrl}:${Math.round(lat * 10) / 10},${Math.round(lng * 10) / 10}:${effectiveLang}`;
      const startedGeneration = generation;
      const cached = !localGet && isCacheAvailable() ? cityNameCache.get(key) : undefined;
      // Keep the strict deadline: lru-cache may still return an entry at exactly its TTL.
      if (cached && cached.expiresAt > Date.now()) return cached.city;

      try {
        const url = new URL(`${baseUrl}/reverse`);
        url.searchParams.set("lat", String(lat));
        url.searchParams.set("lon", String(lng));
        url.searchParams.set("format", "jsonv2");
        url.searchParams.set("addressdetails", "1");
        url.searchParams.set("zoom", "10");
        url.searchParams.set("accept-language", effectiveLang);

        const get = localGet ?? options.transport.fetchJson.bind(options.transport);
        const result = await get<{
          address?: { city?: string; town?: string; village?: string };
        }>(url.toString(), {
          headers: { "User-Agent": options.transport.userAgent },
          timeoutMs: 5_000,
          allowedRedirectOrigin: base.origin,
        });
        const city =
          result?.address?.city ?? result?.address?.town ?? result?.address?.village ?? null;

        if (
          generation !== startedGeneration ||
          (options.resolveEndpoint && options.resolveEndpoint()?.url !== baseUrl)
        )
          return null;
        if (!localGet && isCacheAvailable()) {
          cityNameCache.set(key, { city, expiresAt: Date.now() + CITY_NAME_TTL_MS });
        }
        return city;
      } catch {
        return null;
      }
    },
  };
}
