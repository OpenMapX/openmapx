import type {
  LngLat,
  StreetLevelImage,
  StreetLevelLink,
  StreetLevelSearchQuery,
} from "@openmapx/core";
import type {
  HttpClient,
  StreetLevelCapabilities,
  StreetLevelProvider,
} from "@openmapx/integration-framework";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";

const GRAPH = "https://graph.mapillary.com";
const FIELDS =
  "id,creator,computed_geometry,compass_angle,camera_type,captured_at,sequence,thumb_1024_url,thumb_2048_url,thumb_original_url";
// Mapillary's /images endpoint rejects anything wider than ~0.0002 deg per side.
const NEAREST_DELTAS = [0.0001, 0.00015, 0.0002];
/**
 * The documented ceiling for a bbox query on /images: its area "must be
 * smaller than 0.01 degrees square". A 1 km radius is two orders of magnitude
 * under that, so the clamp only ever bites on a malformed radius.
 */
const SEARCH_MAX_BBOX_AREA_DEG2 = 0.01;
const PANO_CAMERA_TYPES = new Set(["spherical", "equirectangular"]);

interface GraphImage {
  id: string;
  creator?: { username?: string };
  computed_geometry?: { type: "Point"; coordinates: [number, number] };
  geometry?: { type: "Point"; coordinates: [number, number] };
  compass_angle?: number;
  camera_type?: string;
  captured_at?: number;
  sequence?: string;
  thumb_1024_url?: string;
  thumb_2048_url?: string;
  thumb_original_url?: string;
}

interface GraphImagesResponse {
  data?: GraphImage[];
}

function coordinatesOf(raw: GraphImage): LngLat {
  return ((raw.computed_geometry ?? raw.geometry)?.coordinates ?? [0, 0]) as LngLat;
}

export function graphImageToStreetLevelImage(
  raw: GraphImage,
  providerId: string,
): StreetLevelImage {
  const isPano = PANO_CAMERA_TYPES.has(raw.camera_type ?? "");

  return {
    id: raw.id,
    author: raw.creator?.username?.trim() || undefined,
    providerId,
    lngLat: coordinatesOf(raw),
    heading: raw.compass_angle,
    capturedAt: raw.captured_at ? new Date(raw.captured_at).toISOString() : undefined,
    isPano,
    fovDeg: isPano ? 360 : undefined,
    sequenceId: raw.sequence,
    assets: {
      thumb: raw.thumb_1024_url,
      sd: raw.thumb_2048_url,
      hd: raw.thumb_original_url,
    },
    licensing: licensingFromDeclaration("CC-BY-SA-4.0", undefined, "Mapillary image", "imagery"),
    pageUrl: `https://www.mapillary.com/app/?pKey=${raw.id}`,
  };
}

export function createMapillaryProvider(options: {
  http: HttpClient;
  accessToken: string;
  tileUrlTemplate: string;
}): StreetLevelProvider {
  const id = "mapillary";
  const graph = <T>(path: string, params: Record<string, string>) =>
    options.http.get<T>(`${GRAPH}${path}`, {
      params: { ...params, fields: FIELDS, access_token: options.accessToken },
    });

  async function fetchImage(imageId: string): Promise<GraphImage> {
    // A failure rejects: an upstream timeout or rate-limit must not be reported
    // to the user as "this image does not exist".
    return graph<GraphImage>(`/${encodeURIComponent(imageId)}`, {});
  }

  function toLink(raw: GraphImage, rel: StreetLevelLink["rel"]): StreetLevelLink {
    return {
      id: raw.id,
      providerId: id,
      lngLat: coordinatesOf(raw),
      rel,
      capturedAt: raw.captured_at ? new Date(raw.captured_at).toISOString() : undefined,
    };
  }

  return {
    id,
    name: "Mapillary",

    capabilities(): StreetLevelCapabilities {
      return {
        id,
        name: "Mapillary",
        color: "#05cb63",
        licenseUrl: "https://www.mapillary.com/terms",
        // privacyUrl is filled in from the manifest by the street-level-imagery route.
        // Imagery is fetched through the backend image proxy, so the
        // browser never contacts the provider directly.
        endUserExposure: "server-only",
        // Mapillary's Terms forbid use "in connection with real-time navigation
        // or route guidance", so this capability must remain disabled.
        allowsNavigationUse: false,
        coverage: {
          kind: "mvt",
          tileUrlTemplate: options.tileUrlTemplate,
          minzoom: 6,
          maxzoom: 14,
          layers: { sequences: "sequence", pictures: "image" },
          layerSourceIds: { sequence: ["mapillary"], image: ["mapillary"] },
          props: {
            id: "id",
            isPano: "is_pano",
            panoValue: true,
            heading: "compass_angle",
            capturedAt: "captured_at",
          },
        },
        // /images has no look-at concept and no heading parameter; the route
        // filters by heading client-side.
        search: { heading: false, capturedAfter: true, lookingAt: false },
      };
    },

    async findNearest(lngLat: LngLat): Promise<StreetLevelImage | null> {
      const [lng, lat] = lngLat;

      for (const delta of NEAREST_DELTAS) {
        const bbox = `${lng - delta},${lat - delta},${lng + delta},${lat + delta}`;
        const data = await graph<GraphImagesResponse>("/images", { bbox, limit: "20" });
        const images = data.data ?? [];
        const first = images[0];
        if (!first) continue;

        let nearest = first;
        let minDistance = Number.POSITIVE_INFINITY;
        for (const image of images) {
          const [imgLng, imgLat] = coordinatesOf(image);
          const distance = Math.hypot(imgLng - lng, imgLat - lat);
          if (distance < minDistance) {
            minDistance = distance;
            nearest = image;
          }
        }
        return graphImageToStreetLevelImage(nearest, id);
      }
      return null;
    },

    async getImage(imageId: string): Promise<StreetLevelImage | null> {
      return graphImageToStreetLevelImage(await fetchImage(imageId), id);
    },

    async getLinks(imageId: string): Promise<StreetLevelLink[]> {
      // Mapillary exposes no cross-sequence neighbour concept, so navigation
      // is limited to stepping along the image's own sequence.
      const current = await fetchImage(imageId);
      if (!current.sequence) return [];

      // The filter is `sequence_ids` (plural). A singular `sequence_id` on
      // /images returns HTTP 500. The response also carries no guaranteed
      // order, so sort by capture time before treating position as sequence
      // order: index arithmetic on an unordered response misnavigates.
      const data = await graph<GraphImagesResponse>("/images", {
        sequence_ids: current.sequence,
        limit: "500",
      });
      const images = [...(data.data ?? [])].sort(
        (a, b) => (a.captured_at ?? 0) - (b.captured_at ?? 0),
      );
      const index = images.findIndex((image) => image.id === imageId);
      if (index === -1) return [];

      const links: StreetLevelLink[] = [];
      const previous = images[index - 1];
      const next = images[index + 1];
      if (previous) links.push(toLink(previous, "prev"));
      if (next) links.push(toLink(next, "next"));
      return links;
    },

    async searchImages(query: StreetLevelSearchQuery): Promise<StreetLevelImage[]> {
      const params: Record<string, string> = {};
      let latDelta = query.radiusM / 110_970;
      let lngDelta = query.radiusM / (111_320 * Math.cos((query.lngLat[1] * Math.PI) / 180));
      const area = 4 * latDelta * lngDelta;
      if (area >= SEARCH_MAX_BBOX_AREA_DEG2) {
        const shrink = Math.sqrt((SEARCH_MAX_BBOX_AREA_DEG2 * 0.99) / area);
        latDelta *= shrink;
        lngDelta *= shrink;
      }
      params.bbox = [
        query.lngLat[0] - lngDelta,
        query.lngLat[1] - latDelta,
        query.lngLat[0] + lngDelta,
        query.lngLat[1] + latDelta,
      ]
        .map((d) => d.toFixed(7))
        .join(",");
      if (query.capturedAfter) {
        const date = new Date(query.capturedAfter);
        if (!Number.isNaN(date.getTime())) {
          params.start_captured_at = date.toISOString();
        }
      }
      params.limit = String(Math.min(query.limit ?? 20, 50));
      const data = await graph<GraphImagesResponse>("/images", params);
      return (data.data ?? []).map((raw) => graphImageToStreetLevelImage(raw, id));
    },
  };
}
