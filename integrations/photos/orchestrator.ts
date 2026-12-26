import {
  fetchCommonsMetadata,
  isDisplayablePhoto,
  type PlacePhoto,
  parseId,
  type RequestJsonScope,
} from "@openmapx/core";
import {
  collectOrderedProviders,
  type HostIntegrationContext,
} from "@openmapx/integration-framework";
import {
  lookupByNameAndCoords,
  lookupByOsmRef,
} from "@openmapx/integration-geocoding/place-lookup";
import type { PhotoProvider, PhotoQuery } from "@openmapx/provider-kit/photos";
import { projectPhotos } from "./media.js";

// The photos integration's own provider: OSM image tags, put first in every gallery.
const OSM_IMAGES_PROVIDER_ID = "osm-images";
interface ImageTagOptions {
  strict?: boolean;
  signal?: AbortSignal;
  onError?: (error: unknown) => void;
  onPhotos?: (photos: PlacePhoto[]) => void;
  /** Request-local public JSON acquisition; never replaces the host-bound `commons` transport. */
  getJson?: RequestJsonScope["getJson"];
  commons?: {
    getJson: NonNullable<NonNullable<Parameters<typeof fetchCommonsMetadata>[1]>["getJson"]>;
    allowed: () => Promise<boolean>;
  };
}

/** Bound before registration: new Commons requests use only host HTTP/policy. */
export function createOsmImagePhotoProvider(
  ctx: Pick<HostIntegrationContext, "http" | "getDisallowedSourceIds">,
): PhotoProvider {
  const resolve = async (
    tags: Record<string, string>,
    options?: ImageTagOptions,
  ): Promise<PlacePhoto[]> => {
    if (options?.signal?.aborted) {
      if (options.strict) options.signal.throwIfAborted();
      return [];
    }
    const disallowed = (await ctx.getDisallowedSourceIds?.()) ?? new Set<string>();
    if (disallowed.has("osm") || disallowed.has("openstreetmap")) return [];
    return extractImageTagPhotos(tags, {
      ...options,
      commons: {
        getJson: (url, httpOptions) => ctx.http.get(url, httpOptions),
        allowed: async () => !disallowed.has("wikimedia-commons") && !disallowed.has("wikimedia"),
      },
    });
  };
  return {
    id: OSM_IMAGES_PROVIDER_ID,
    name: "OSM image references",
    search: async ({ osmTags, signal }) => {
      if (!osmTags) return [];
      const failures: unknown[] = [];
      const photos = await resolve(osmTags, {
        signal,
        strict: true,
        onError: (error) => failures.push(error),
      });
      if (photos.length === 0 && failures.length > 0) throw failures[0];
      return photos;
    },
    searchByTags: (tags, _limit, options) => resolve(tags, options),
  };
}

/**
 * What choosing photo providers reads. The data-use policy is a required
 * member, not an optional argument, so no caller can ask for providers
 * without it: a photo carries no reference to the integration that supplied
 * it, so a disallowed integration can only be left out before acquisition.
 */
export type PhotoProviderSource = Pick<
  HostIntegrationContext,
  "getProviderOrder" | "getIntegrationsByDomain"
> &
  Pick<Required<HostIntegrationContext>, "getDisallowedIntegrationIds">;

/**
 * Only explicitly selected integrations may receive the query.
 */
export async function getPhotoProviders(source: PhotoProviderSource): Promise<PhotoProvider[]> {
  const disallowed = await source.getDisallowedIntegrationIds();
  const builtIns = new Set(
    source
      .getIntegrationsByDomain("photos")
      .filter((i) => i.isBuiltIn)
      .map((i) => i.id),
  );
  return collectOrderedProviders<PhotoProvider>(source, "photos", { unlisted: "exclude" })
    .filter(({ integrationId }) => !disallowed.has(integrationId))
    .map(({ integrationId, provider }): PhotoProvider => {
      // Only a built-in owner from the host registry can issue a media
      // reference. Neither an extension's provider id nor its result is proof.
      const owner = builtIns.has(integrationId) ? integrationId : "";
      const capture = (photos: PlacePhoto[]) => projectPhotos(photos, owner);
      const byTags = provider.searchByTags?.bind(provider);
      return {
        id: provider.id,
        name: provider.name,
        search: async (query) => capture(await provider.search(query)),
        searchByTags:
          byTags &&
          (async (tags, limit, options?: ImageTagOptions) => {
            const onPhotos = options?.onPhotos;
            const scoped = onPhotos
              ? { ...options, onPhotos: (photos: PlacePhoto[]) => onPhotos(capture(photos)) }
              : options;
            return capture(await byTags(tags, limit, scoped));
          }),
      };
    });
}

/**
 * The photo integrations the data-use policy disallows, sorted. A cache of
 * photos keys by this, so a policy change does not replay a photo of an
 * integration now disallowed, while gating an integration that supplies no
 * photos leaves photo caches alone.
 */
export async function disallowedPhotoIntegrationIds(
  source: PhotoProviderSource,
): Promise<string[]> {
  const disallowed = await source.getDisallowedIntegrationIds();
  const photoIntegrations = new Set(
    source.getIntegrationsByDomain("photos").map((integration) => integration.id),
  );
  return [...photoIntegrations].filter((id) => disallowed.has(id)).sort();
}

/**
 * Queries all photo sources and returns a single merged, deduplicated list.
 *
 * Photo providers handle both coordinate-based and tag-based lookups internally.
 * When `osmTags` are provided in the query, providers that support tag-based
 * lookups will include those results with higher priority.
 *
 * Individual provider failures are dropped; when every provider failed the
 * search rejects, since an empty gallery would be cached as "no photos here".
 */
export async function searchPhotos(
  query: PhotoQuery,
  providers: PhotoProvider[],
): Promise<PlacePhoto[]> {
  const totalLimit = query.limit ?? 20;
  const perProvider = Math.max(6, Math.ceil(totalLimit / Math.max(providers.length, 1)));

  const results = await Promise.allSettled(
    providers.map((p) => p.search({ ...query, limit: perProvider })),
  );
  // The OSM image-tag provider has nothing to ask without image tags, so an
  // empty result of it does not count as having answered.
  const asked = results.filter(
    (result, index) =>
      providers[index]?.id !== OSM_IMAGES_PROVIDER_ID ||
      result.status === "rejected" ||
      result.value.length > 0,
  );
  const failures = asked.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (asked.length > 0 && failures.length === asked.length) {
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      "every photo provider failed",
    );
  }

  // OSM image tags first (highest priority), then provider results
  const all: PlacePhoto[] = [];
  const imageResult =
    results[providers.findIndex((provider) => provider.id === OSM_IMAGES_PROVIDER_ID)];
  if (imageResult?.status === "fulfilled") all.push(...imageResult.value);
  for (const [index, result] of results.entries()) {
    if (providers[index]?.id !== OSM_IMAGES_PROVIDER_ID && result.status === "fulfilled")
      all.push(...result.value);
  }

  return deduplicatePhotos(all, totalLimit);
}

/**
 * Fast tag-based photo lookup for hero images on place detail pages.
 * Only calls providers that support searchByTags — no geo-search, no coordinate queries.
 * Never throws — individual provider failures are silently dropped.
 */
export async function searchHeroPhotos(
  osmTags: Record<string, string>,
  providers: PhotoProvider[],
  options?: ImageTagOptions,
): Promise<PlacePhoto[]> {
  // Start independent OSM tag and provider work together. Incremental photos
  // let a bounded card request keep a completed source if another stalls.
  const contextual = providers.find((provider) => provider.id === OSM_IMAGES_PROVIDER_ID);
  const imageTask = contextual?.searchByTags
    ? contextual.searchByTags(osmTags, undefined, options)
    : Promise.resolve([]);
  const tagPromises: Promise<PlacePhoto[]>[] = [];
  for (const p of providers) {
    if (p.id !== OSM_IMAGES_PROVIDER_ID && p.searchByTags)
      tagPromises.push(
        p.searchByTags(osmTags, undefined, options).then(
          (photos) => {
            options?.onPhotos?.(photos);
            return photos;
          },
          (error) => {
            options?.onError?.(error);
            throw error;
          },
        ),
      );
  }
  const [imageResult, ...results] = await Promise.allSettled([imageTask, ...tagPromises]);

  const all: PlacePhoto[] = imageResult.status === "fulfilled" ? [...imageResult.value] : [];
  if (imageResult.status === "rejected") options?.onError?.(imageResult.reason);
  for (const result of results) {
    if (result.status === "fulfilled") all.push(...result.value);
  }

  return deduplicatePhotos(all, 6);
}

/**
 * Extract photos from OSM `image` tags.
 * Handles: `image`, `image:0`, `image:1`, ...
 * Values can be direct URLs or Wikimedia Commons filenames.
 */
async function extractImageTagPhotos(
  tags: Record<string, string>,
  options?: ImageTagOptions,
): Promise<PlacePhoto[]> {
  const photos: PlacePhoto[] = [];
  const seen = new Set<string>();

  // Collect image tag values in order: image, image:0, image:1, ...
  const imageValues: string[] = [];
  if (tags.image) imageValues.push(tags.image);
  for (let i = 0; i <= 20; i++) {
    const v = tags[`image:${i}`];
    if (v) imageValues.push(v);
  }

  // Resolve Commons metadata in parallel.
  const resolved = await Promise.allSettled(
    imageValues.map((raw) =>
      resolveImageValue(raw, options).then(
        (urls) => {
          if (urls?.length) {
            options?.onPhotos?.(urls.filter(isDisplayablePhoto));
          }
          return urls;
        },
        (error) => {
          options?.onError?.(error);
          throw error;
        },
      ),
    ),
  );

  for (const result of resolved) {
    if (result.status !== "fulfilled") {
      continue;
    }
    if (!result.value) continue;
    for (const photo of result.value) {
      if (!isDisplayablePhoto(photo) || seen.has(photo.url)) continue;
      seen.add(photo.url);
      photos.push(photo);
    }
  }

  return photos;
}

/**
 * Resolve an OSM image tag value to one or more displayable URLs.
 */
async function resolveImageValue(
  value: string,
  options?: ImageTagOptions,
): Promise<PlacePhoto[] | null> {
  // Wikimedia Commons filename: "File:Example.jpg"
  if (value.startsWith("File:")) {
    const filename = value.slice(5);
    if (!options?.commons || !(await options.commons.allowed())) return null;
    const metadata = await fetchCommonsMetadata([filename], {
      strict: options.strict,
      signal: options.signal,
      getJson: options.commons.getJson,
    });
    const photo = metadata.get(filename.replace(/_/g, " "));
    return photo ? [photo] : null;
  }

  // Not a URL
  if (!value.startsWith("http://") && !value.startsWith("https://")) return null;

  // Share pages and Google-hosted previews have no approved acquisition path.
  const url = URL.parse(value);
  if (
    !url ||
    ["photos.app.goo.gl", "photos.google.com"].includes(url.hostname) ||
    url.hostname.endsWith(".googleusercontent.com")
  )
    return null;
  const filePath =
    url.hostname === "commons.wikimedia.org"
      ? url.pathname.match(/^\/wiki\/Special:FilePath\/(.+)$/)
      : null;
  const uploaded = ["upload.wikimedia.org", "thumb.wikimedia.org"].includes(url.hostname)
    ? url.pathname.match(/^\/wikipedia\/commons\/(?:thumb\/)?[a-f0-9]\/[a-f0-9]{2}\/([^/]+)/)
    : null;
  const file = filePath?.[1] ?? uploaded?.[1];
  if (file) {
    const filename = decodeURIComponent(file).replace(/_/g, " ");
    if (!options?.commons || !(await options.commons.allowed())) return null;
    const metadata = await fetchCommonsMetadata([filename], {
      strict: options.strict,
      signal: options.signal,
      getJson: options.commons.getJson,
    });
    const photo = metadata.get(filename);
    return photo ? [photo] : null;
  }
  return [{ url: value, source: "osm" }];
}

/**
 * The photos of a place, best first. A file named in the tags and the lead
 * image of the Wikidata item or Wikipedia article were each picked to show the
 * place. A Commons category lists whatever is filed under it, old plans and
 * details included, so its files come last.
 */
export function mergePlacePhotos(
  osmTags: Record<string, string> | undefined,
  tagPhotos: PlacePhoto[],
  leadPhotos: PlacePhoto[],
): PlacePhoto[] {
  const commons = osmTags?.wikimedia_commons?.trim();
  const onlyCategory = commons && !commons.startsWith("File:") && !osmTags?.image;
  return deduplicatePhotos(
    onlyCategory ? [...leadPhotos, ...tagPhotos] : [...tagPhotos, ...leadPhotos],
  );
}

/**
 * Deduplicate photos by extracting a stable key from each URL.
 * Handles Wikimedia URL variants (Special:FilePath vs upload.wikimedia.org).
 */
function deduplicatePhotos(photos: PlacePhoto[], limit = 20): PlacePhoto[] {
  const seen = new Set<string>();
  const unique: PlacePhoto[] = [];
  for (const p of photos) {
    if (!isDisplayablePhoto(p)) continue;
    const key = dedupKey(p.url);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(p);
    if (unique.length >= limit) break;
  }
  return unique;
}

/**
 * Extract a stable dedup key from a photo URL.
 * Wikimedia URLs come in two forms that refer to the same image:
 *   - Special:FilePath/Filename.jpg?width=800
 *   - upload.wikimedia.org/.../thumb/.../800px-Filename.jpg
 * We extract the base filename to catch both.
 */
function dedupKey(raw: string): string {
  const url = raw.split("#omx=")[0] ?? raw;
  // Special:FilePath/Filename.jpg?width=800 -> filename.jpg
  const [, filePathName] = url.match(/Special:FilePath\/([^?]+)/) ?? [];
  if (filePathName !== undefined) return decodeURIComponent(filePathName).toLowerCase();

  // upload.wikimedia.org/.../thumb/a/ab/Filename.jpg/800px-Filename.jpg -> filename.jpg
  const [, uploadName] =
    url.match(
      /upload\.wikimedia\.org\/wikipedia\/\w+\/(?:thumb\/)?[a-f0-9]\/[a-f0-9]{2}\/([^/]+)/,
    ) ?? [];
  if (uploadName !== undefined) return decodeURIComponent(uploadName).toLowerCase();

  // Fallback: normalize generic URL patterns
  return url
    .replace(/\?width=\d+/, "")
    .replace(/\/\d+px-/, "/0px-")
    .replace(/\/thumb\//, "/");
}

/** Resolve OSM tags for a place by ID or coordinates+name. Returns undefined on failure. */
export async function resolveOsmTags(
  placeId: string,
  name: string | undefined,
  lat: number,
  lng: number,
): Promise<Record<string, string> | undefined> {
  try {
    const parsed = parseId(placeId);
    if (parsed?.scheme === "osm") {
      const [, osmType, osmId] = parsed.value.match(/^(node|way|relation)\/(\d+)/) ?? [];
      if (osmType !== undefined && osmId !== undefined) {
        const place = await lookupByOsmRef(osmType, osmId, placeId);
        return place?.osmTags ?? undefined;
      }
    }
    if (name) {
      const place = await lookupByNameAndCoords(name, lat, lng, placeId);
      return place?.osmTags ?? undefined;
    }
  } catch {
    // Tag resolution failed — coordinate-based providers will still work
  }
  return undefined;
}
