import { AsyncLocalStorage } from "node:async_hooks";
import {
  lookupByCoords,
  lookupByNameAndCoords,
  placeIndexVersion,
} from "@integrations/geocoding/place-lookup";
import { projectPhotos } from "@integrations/photos/media";
import { disallowedPhotoIntegrationIds } from "@integrations/photos/orchestrator";
import {
  buildPlaceDetailsRequest,
  type CategoryCardEnrichmentResponse,
  categoryPlaceToPlace,
  isDisplayablePhoto,
  openingHoursSourceFromOsm,
  type Place,
  parseId,
} from "@openmapx/core";
import { ambientPlaceToCategoryPlace } from "@openmapx/core/ambient-places";
import { readAmbientPlaceByGers } from "@openmapx/core/ambient-places-server";
import { currentOpeningHoursInfo } from "@openmapx/core/server";
import { isGeorsActive } from "@openmapx/integration-framework";
import { getPlaceResolver, type PlaceResolverContext } from "@openmapx/place-ids";
import type { FastifyPluginAsync } from "fastify";
import { sql } from "../db/index.js";
import { isEnabledIntegrationScheme } from "../integration-host.js";
import {
  CARD_DEADLINE_MS,
  type CardRequest,
  enrichCard,
  normalizeCardRequest,
} from "../services/place-details/card-cache.js";
import {
  enrichPlace,
  PLACE_DETAIL_DEADLINE_MS,
  photoProviderHost,
  placeEnrichQueue,
} from "../services/place-details/enrichment.js";
import { providerNamespace } from "../services/provider-access";
import { isWorkAdmissionError, type WorkAdmissionError } from "../utils/bounded-work-queue.js";
import { cacheGet, hashKey, TTL, withCache } from "../utils/cache.js";
import { requestNetworkKey } from "../utils/rate-limit.js";
import { bindRequestAbort, withDeadline } from "../utils/request-abort.js";
import { declareRouteAuth } from "../utils/route-auth.js";

interface PlaceByIdQuery {
  lat?: string;
  lng?: string;
  name?: string;
  lang?: string;
  savedReference?: string;
  hasAddress?: string;
}

interface CacheableError {
  statusCode: number;
  message: string;
}

function isDeadlineReason(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === "TimeoutError";
}

function admissionStatus(error: WorkAdmissionError): number {
  return error.reason === "client-capacity" ? 429 : 503;
}

export const placesRoute: FastifyPluginAsync = async (fastify) => {
  declareRouteAuth(fastify, "public");

  fastify.post<{ Body: unknown }>("/places/card-enrichment", {
    bodyLimit: 128 * 1024,
    handler: async (req, reply) => {
      const body = normalizeCardRequest(req.body);
      if (!body) return reply.status(400).send({ error: "Invalid card enrichment request" });
      const disconnect = bindRequestAbort(req, reply);
      try {
        const request: CardRequest = {
          client: requestNetworkKey(req),
          deadlineAt: Date.now() + CARD_DEADLINE_MS,
          signal: disconnect.signal,
        };
        const results = await Promise.all(
          body.places.map((place) => enrichCard(place, body.lang, request)),
        );
        reply.header("Cache-Control", "private, no-store");
        return { results } satisfies CategoryCardEnrichmentResponse;
      } finally {
        disconnect.dispose();
      }
    },
  });

  fastify.get<{
    Params: { id: string };
    Querystring: PlaceByIdQuery;
  }>("/places/:id", {
    schema: {
      params: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" } },
      },
      querystring: {
        type: "object",
        properties: {
          lat: { type: "string" },
          lng: { type: "string" },
          name: { type: "string" },
          lang: { type: "string" },
          savedReference: { type: "string", enum: ["1"] },
          hasAddress: { type: "string" },
        },
      },
    },
    handler: async (req, reply) => {
      const rawId = req.params.id;
      const lang = req.query.lang;
      const hasAddress = req.query.hasAddress === "1";
      const latInput = Number.parseFloat(req.query.lat ?? "");
      const lngInput = Number.parseFloat(req.query.lng ?? "");
      const placeRequest = buildPlaceDetailsRequest({
        id: rawId,
        savedReference: req.query.savedReference === "1",
        coordinates:
          Number.isFinite(latInput) && Number.isFinite(lngInput) ? [lngInput, latInput] : undefined,
        name: req.query.name,
        lang,
        hasAddress,
      });
      // The shared canonical identity contains every normalized input that can
      // affect resolution or enrichment. Hash the structured value so
      // unconstrained string fields cannot create separator collisions.
      const disconnect = bindRequestAbort(req, reply);
      const waiting = withDeadline(disconnect.signal, PLACE_DETAIL_DEADLINE_MS);
      try {
        const parsedId = parseId(rawId);
        const needsAlias = parsedId?.scheme === "overture" && !getPlaceResolver("overture");
        const published = needsAlias ? await readAmbientPlaceByGers(sql, parsedId.value) : null;
        // A saved-list read and a shared link can carry the same name and
        // coordinates. Neither may substitute a nearby place for an exact ID.
        if (needsAlias && !published) {
          return reply.header("Cache-Control", "no-store").status(404).send({
            error: "No published place data for this reference",
          });
        }
        // Check before the cache as well as dispatch: a disabled provider may
        // still have live entries, and a freeform lookup can have identical hints.
        const exact =
          placeRequest.identity.savedReference ||
          parsedId?.scheme === "saved" ||
          parsedId?.scheme === "label";
        if (exact && !published && (!parsedId || !getPlaceResolver(parsedId.scheme))) {
          return reply
            .header("Cache-Control", "no-store")
            .status(404)
            .send({ error: "Live place details unavailable" });
        }
        // The enriched place holds hero photos, so a photo integration the
        // policy now disallows must not be replayed from the cached place.
        const disallowedPhotoIntegrations = await disallowedPhotoIntegrationIds(photoProviderHost);
        // The local pair can change without an API restart. Still coalesce
        // concurrent work, but never replay unversioned details across imports.
        const local = isGeorsActive();
        const cacheKey = hashKey(
          local ? "local:geors:place" : "cache:place-v4-photo-metadata",
          published
            ? {
                ...placeRequest.identity,
                ambientGeneration: published.generation,
                disallowedPhotoIntegrations,
              }
            : { ...placeRequest.identity, disallowedPhotoIntegrations },
        );
        // A place some enrichment failed for is cached briefly, so the next
        // request asks again instead of serving it without photos, rating or
        // description for a day.
        let complete = true;
        const onIncomplete = () => {
          complete = false;
        };
        const ttlFor = () => (complete ? TTL.places.detail : TTL.incomplete);
        const cached: typeof withCache = local ? (_key, _ttl, load) => load() : withCache;
        // What other sources add belongs to the place exactly as this version of
        // the local index has it. It is kept, or every view and every refresh of
        // an open place would ask Wikimedia and the others again.
        const enrich = (place: Place, signal: AbortSignal) => {
          const load = () =>
            enrichPlace(place, placeRequest.identity.lang ?? undefined, signal, onIncomplete);
          const index = placeIndexVersion(place);
          // A boundary can change with the index while the place reads the same.
          if (!local || (!index && place.osmTags?.boundary)) return load();
          return withCache(
            hashKey("cache:place-enrichment", { request: cacheKey, place, index }),
            TTL.places.detail,
            load,
            { ttlFor },
          );
        };
        const resolveAndEnrich = (signal: AbortSignal) =>
          cached(
            cacheKey,
            TTL.places.detail,
            async () => {
              const latQ = placeRequest.identity.lat ?? Number.NaN;
              const lngQ = placeRequest.identity.lng ?? Number.NaN;
              const resolverCtx: PlaceResolverContext = {
                lang: placeRequest.identity.lang ?? undefined,
                lat: Number.isFinite(latQ) ? latQ : undefined,
                lng: Number.isFinite(lngQ) ? lngQ : undefined,
                hasAddress,
              };

              // Registered resolver dispatch — each scheme's owner integration
              // registers a resolver at boot (see `integrations/geocoding`,
              // `integrations/geocoding-db-ris`, and the per-provider data-source
              // resolvers registered via `createDataSourceResolver`).
              if (parsedId) {
                const resolver = getPlaceResolver<Place>(parsedId.scheme);
                if (resolver) {
                  const resolved = await resolver(parsedId.value, resolverCtx);
                  if (!resolved) {
                    const err: CacheableError = {
                      statusCode: 404,
                      message: `No match for ${rawId}`,
                    };
                    throw err;
                  }
                  return enrich(resolved, signal);
                }
                // The optional search provider may be disabled. An ambient
                // publication still owns its GERS identity; never snap that record
                // to a neighboring OSM object through coordinate fallback.
                if (published) {
                  return enrich(
                    categoryPlaceToPlace(
                      ambientPlaceToCategoryPlace(
                        published.place,
                        placeRequest.identity.lang ?? "en",
                      ),
                    ),
                    signal,
                  );
                }
                // No resolver registered for this scheme. The coord-fallback
                // below would happily snap to the nearest OSM POI — fine for
                // freeform UI schemes (basemap POI clicks,
                // street-level imagery drops) that aren't backed by any integration,
                // dangerous for an integration whose `setup()` failed and
                // never got to register its resolver. The manifest registry
                // tells us which is which: enabled integration schemes are strict.
                // Exact references stay exact even if a resolver disappears during a reload.
                if (
                  exact ||
                  parsedId.scheme === "osm" ||
                  parsedId.scheme === "overture" ||
                  isEnabledIntegrationScheme(parsedId.scheme)
                ) {
                  fastify.log.warn(
                    { scheme: parsedId.scheme },
                    "places: integration scheme has no resolver; refusing coord-fallback",
                  );
                  const err: CacheableError = {
                    statusCode: 404,
                    message: `No resolver for scheme '${parsedId.scheme}'`,
                  };
                  throw err;
                }
              }

              // Coord-fallback path for schemes without a registered resolver
              // (coordinate fallbacks, opaque deep-link
              // ids). Requires lat/lng/name — without them there's nothing to do.
              const lat = latQ;
              const lng = lngQ;
              const name = placeRequest.identity.name ?? "";

              if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
                const err: CacheableError = {
                  statusCode: 400,
                  message: "Non-resolvable place ID requires lat and lng query parameters",
                };
                throw err;
              }

              if (!name) {
                const err: CacheableError = {
                  statusCode: 400,
                  message: "Non-resolvable place ID requires lat, lng, and name query parameters",
                };
                throw err;
              }

              const place =
                (await lookupByNameAndCoords(
                  name,
                  lat,
                  lng,
                  rawId,
                  placeRequest.identity.lang ?? undefined,
                )) ??
                (await lookupByCoords(lat, lng, rawId, placeRequest.identity.lang ?? undefined));

              if (!place) {
                const err: CacheableError = {
                  statusCode: 404,
                  message: `No OSM match found near [${lat}, ${lng}]`,
                };
                throw err;
              }

              return enrich(place, signal);
            },
            { ttlFor },
          );
        // Cached details never enter the queue. A miss is admitted against the
        // global and per-network budget, and equal requests share one execution.
        const workKey = cacheKey + providerNamespace();
        const result =
          (local ? null : await cacheGet<Place>(workKey)) ??
          (await placeEnrichQueue.run(
            {
              key: workKey,
              client: requestNetworkKey(req),
              deadlineAt: Date.now() + PLACE_DETAIL_DEADLINE_MS,
              signal: waiting,
            },
            // A previous request can release the queue slot from a different policy scope.
            AsyncLocalStorage.bind(resolveAndEnrich),
          ));
        const openingHoursInfo = await currentOpeningHoursInfo(result.openingHours, {
          lat: result.coordinates[1],
          lon: result.coordinates[0],
          countryCode: result.countryCode,
        });
        reply.header("Cache-Control", "no-store");
        const openingHoursSource = result.openingHours
          ? (result.openingHoursSource ?? openingHoursSourceFromOsm(result.id, result.osmTags))
          : undefined;
        const current = { ...result, openingHoursInfo, openingHoursSource };
        return current.photos
          ? { ...current, photos: projectPhotos(current.photos).filter(isDisplayablePhoto) }
          : current;
      } catch (err) {
        if (isWorkAdmissionError(err)) {
          return reply
            .header("Retry-After", String(Math.ceil(err.retryAfterMs / 1000)))
            .status(admissionStatus(err))
            .send({ error: err.message });
        }
        if (waiting.aborted) {
          // Either the shared deadline passed or the client is gone; neither is a server fault.
          return isDeadlineReason(waiting.reason)
            ? reply.status(504).send({ error: "Place details took too long" })
            : reply.status(503).send({ error: "Request cancelled" });
        }
        const e = err as CacheableError;
        const statusCode = e.statusCode ?? 500;
        // Without a lookup service, as in a new installation, this is no fault to report.
        const unavailable = statusCode === 503;
        if (statusCode >= 500 && !unavailable)
          fastify.log.error({ err }, "places: details could not be read");
        return reply
          .header("Cache-Control", "no-store")
          .status(statusCode)
          .send({
            error: unavailable
              ? "Place details are unavailable"
              : statusCode >= 500
                ? "Internal server error"
                : e.message,
          });
      } finally {
        disconnect.dispose();
      }
    },
  });
};
