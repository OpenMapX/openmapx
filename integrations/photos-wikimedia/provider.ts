import {
  type CommonsPage,
  fetchCommonsMetadata,
  fetchJson,
  isDisplayablePhoto,
  mediaWikiError,
  type PlacePhoto,
  parseCommonsPage,
} from "@openmapx/core";
import type { PhotoProvider, PhotoQuery } from "@openmapx/provider-kit/photos";

/** Max original file size in bytes (50 MB). Filters out satellite/aerial imagery. */
const MAX_FILE_SIZE = 50 * 1024 * 1024;
/** Max original dimension in pixels. Filters out very large orthophotos. */
const MAX_DIMENSION = 8000;
/** Logos, plans and coats of arms, which a category lists among its photos. */
const DRAWING_EXTENSION = /\.svg$/i;
/** File extensions to reject (checked on the original filename, not the thumbnail URL). */
const REJECTED_EXTENSIONS = /\.(svg|pdf|ogg|ogv|webm|tiff?|djvu|xcf|stl|gif)$/i;

const MAX_TAG_PHOTOS = 6;

type TagSearchOptions = NonNullable<Parameters<NonNullable<PhotoProvider["searchByTags"]>>[2]>;

export const wikimediaProvider: PhotoProvider = {
  id: "wikimedia",
  name: "Wikimedia Commons",

  async search(query: PhotoQuery): Promise<PlacePhoto[]> {
    // Tag-based results first (higher priority), then geo-search. Either lookup
    // may fail alone; only when every lookup failed is there no answer.
    const { osmTags, limit, signal } = query;
    const [geoResult, tagResult] = await Promise.allSettled([
      searchByGeo(query),
      ...(osmTags && commonsTag(osmTags)
        ? [searchByTags(osmTags, limit, { strict: true, signal })]
        : []),
    ]);
    if (geoResult.status === "rejected" && tagResult?.status !== "fulfilled")
      throw geoResult.reason;
    return [
      ...(tagResult?.status === "fulfilled" ? tagResult.value : []),
      ...(geoResult.status === "fulfilled" ? geoResult.value : []),
    ];
  },

  async searchByTags(
    osmTags: Record<string, string>,
    limit?: number,
    options?: TagSearchOptions,
  ): Promise<PlacePhoto[]> {
    return searchByTags(osmTags, limit, options);
  },
};

function commonsTag(osmTags: Record<string, string>): string | undefined {
  return osmTags.wikimedia_commons?.trim() || undefined;
}

/** Tag-based lookup from the OSM `wikimedia_commons` tag (File: or Category:). */
async function searchByTags(
  osmTags: Record<string, string>,
  limit?: number,
  options?: TagSearchOptions,
): Promise<PlacePhoto[]> {
  const tag = commonsTag(osmTags);
  if (!tag) return [];

  if (tag.startsWith("File:")) {
    const filename = tag.slice(5);
    const rejectedNonImageFiles = new Set<string>();
    const metadata = await fetchCommonsMetadata([filename], { rejectedNonImageFiles, ...options });
    const normalizedFilename = filename.replace(/_/g, " ");
    const richPhoto = metadata.get(normalizedFilename);
    if (richPhoto) return isDisplayablePhoto(richPhoto) ? [richPhoto] : [];
    return [];
  }

  // Category — fetch members with full metadata in one call
  const category = tag.startsWith("Category:") ? tag : `Category:${tag}`;
  const maxPhotos = Math.min(limit ?? MAX_TAG_PHOTOS, MAX_TAG_PHOTOS);
  const url = new URL("https://commons.wikimedia.org/w/api.php");
  url.searchParams.set("action", "query");
  url.searchParams.set("generator", "categorymembers");
  url.searchParams.set("gcmtitle", category);
  url.searchParams.set("gcmtype", "file");
  url.searchParams.set("gcmnamespace", "6");
  url.searchParams.set("gcmlimit", String(maxPhotos));
  url.searchParams.set("prop", "imageinfo|coordinates");
  url.searchParams.set("iiprop", "url|extmetadata|size|mime|mediatype");
  url.searchParams.set("iiurlwidth", "800");
  url.searchParams.set("format", "json");

  const data = await fetchJson<{ query?: { pages?: Record<string, CommonsPage> } }>(
    url.toString(),
    {
      timeoutMs: 4000,
      ...(options?.strict ? {} : { nullOnError: true as const }),
      signal: options?.signal,
      headers: { Accept: "application/json" },
    },
  );
  const failure = mediaWikiError(data);
  if (failure && options?.strict) throw failure;
  if (!data || failure) return [];
  const photos: PlacePhoto[] = [];
  for (const page of Object.values(data.query?.pages ?? {})) {
    if (DRAWING_EXTENSION.test(page.title ?? "")) continue;
    const photo = parseCommonsPage(page);
    if (photo) photos.push(photo);
  }
  return photos;
}

/** Coordinate-based geosearch on Wikimedia Commons, nearest first. */
async function searchByGeo(query: PhotoQuery): Promise<PlacePhoto[]> {
  const limit = query.limit ?? 8;

  const url = new URL("https://commons.wikimedia.org/w/api.php");
  url.searchParams.set("action", "query");
  url.searchParams.set("generator", "geosearch");
  url.searchParams.set("ggsprimary", "all");
  url.searchParams.set("ggsnamespace", "6");
  url.searchParams.set("ggscoord", `${query.lat}|${query.lng}`);
  url.searchParams.set("ggsradius", "500");
  url.searchParams.set("ggslimit", String(limit));
  url.searchParams.set("prop", "imageinfo|coordinates");
  // A file may carry only the location of what it shows, not of the camera.
  url.searchParams.set("coprimary", "all");
  url.searchParams.set("colimit", "max");
  url.searchParams.set("iiprop", "url|extmetadata|size|mime|mediatype");
  url.searchParams.set("iiurlwidth", "800");
  url.searchParams.set("format", "json");

  const data = await fetchJson<{ query?: { pages?: Record<string, CommonsPage> } }>(
    url.toString(),
    { timeoutMs: 5000, signal: query.signal, headers: { Accept: "application/json" } },
  );
  const failure = mediaWikiError(data);
  if (failure) throw failure;
  const pages = data.query?.pages;
  if (!pages) return [];

  const photos: PlacePhoto[] = [];

  const nearestFirst = Object.values(pages).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  for (const page of nearestFirst) {
    const info = page.imageinfo?.[0];
    if (!info) continue;

    const filename = page.title?.replace(/^File:/, "") ?? "";

    // Filter by original filename extension (thumbnails are JPEG even for TIF originals)
    if (REJECTED_EXTENSIONS.test(filename)) continue;

    // Filter out very large images (satellite/aerial orthophotos)
    if (info.size && info.size > MAX_FILE_SIZE) continue;
    if ((info.width && info.width > MAX_DIMENSION) || (info.height && info.height > MAX_DIMENSION))
      continue;

    const photo = parseCommonsPage(page);
    if (photo) photos.push(photo);
  }

  return photos;
}
