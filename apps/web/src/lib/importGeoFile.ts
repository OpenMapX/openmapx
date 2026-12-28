"use client";

import {
  parseSavedPlaceContributors,
  savedPlaceContributors,
} from "@openmapx/core/saved-place-contributors";
import { withFeatureContributors } from "@openmapx/mobility-core/contributors";
import { gpx, kml } from "@tmcw/togeojson";
import { decodeImportedText } from "./decodeImportedText";
import { showImportedGeometry } from "./importedTracks";
import {
  assertImportSize,
  boundedJsonNesting,
  ImportTooLargeError,
  validImportedCollection,
} from "./validateImportedGeometry";

/** Extensions the importer (and the manifest file_handlers) accept. */
export const IMPORT_ACCEPT = ".gpx,.geojson,.json,.kml";

const GPX_1_1_NS = "http://www.topografix.com/GPX/1/1";
const SAVED_PLACE_NS = "https://openmapx.org/ns/saved-place/1";

function toFeatureCollection(data: unknown): GeoJSON.FeatureCollection | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as { type?: unknown; features?: unknown };
  if (obj.type === "FeatureCollection" && Array.isArray(obj.features)) {
    return data as GeoJSON.FeatureCollection;
  }
  if (obj.type === "Feature") {
    return { type: "FeatureCollection", features: [data as GeoJSON.Feature] };
  }
  // Bare geometry (Point/LineString/Polygon/…).
  if (typeof obj.type === "string") {
    return {
      type: "FeatureCollection",
      features: [{ type: "Feature", properties: {}, geometry: data as GeoJSON.Geometry }],
    };
  }
  return null;
}

/** Longest name shown beside a point; files may hold anything under `name`. */
const MAX_NAME_LENGTH = 200;

function importedName(name: unknown): string {
  return typeof name === "string" || typeof name === "number"
    ? String(name).trim().slice(0, MAX_NAME_LENGTH)
    : "";
}

/** Imported display receipts are projected from the closed saved-field contract only.
 * The overlay adds the owner of a name where it shows one. Ignore arbitrary serialized map owners.
 */
function importedFeature(feature: GeoJSON.Feature): GeoJSON.Feature {
  const {
    _mapAttributions: _untrusted,
    fieldContributors: raw,
    description: _description,
    icon: _icon,
    // The time of every point: nothing shows it, and the map would copy it into each of its tiles.
    coordinateProperties: _times,
    styleUrl: _styleUrl,
    name,
    ...properties
  } = feature.properties ?? {};
  const captured = parseSavedPlaceContributors(raw);
  const clean = {
    ...feature,
    properties: {
      ...properties,
      name: importedName(name),
      ...(captured === undefined ? {} : { fieldContributors: captured }),
    },
  };
  return withFeatureContributors(clean, savedPlaceContributors(captured, ["lat", "lng"]));
}

/**
 * Parse a GeoJSON / GPX / KML file's text into a FeatureCollection. Returns null
 * for unsupported extensions, malformed XML/JSON, or empty results, and throws
 * an ImportTooLargeError for more than the map can show.
 */
export function parseGeoFile(filename: string, text: string): GeoJSON.FeatureCollection | null {
  const lower = filename.toLowerCase();
  try {
    if (lower.endsWith(".geojson") || lower.endsWith(".json")) {
      if (!boundedJsonNesting(text)) return null;
      const fc = toFeatureCollection(JSON.parse(text));
      return fc && validImportedCollection(fc)
        ? { ...fc, features: fc.features.map(importedFeature) }
        : null;
    }
    if (lower.endsWith(".gpx") || lower.endsWith(".kml")) {
      if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(text)) return null;
      const doc = new DOMParser().parseFromString(text, "application/xml");
      if (doc.querySelector("parsererror")) return null;
      // Sensor readings, for which the converter keeps one more list per kind and track.
      for (const node of doc.querySelectorAll("trkpt > extensions, rtept > extensions")) {
        node.remove();
      }
      const parsed = lower.endsWith(".gpx") ? gpx(doc) : kml(doc);
      // togeojson can emit features with null geometry — drop them.
      const features = parsed.features.filter((f): f is GeoJSON.Feature => f.geometry != null);
      if (lower.endsWith(".gpx")) {
        // togeojson intentionally drops custom GPX extensions. Recover only our namespaced
        // waypoint capture, matched by geometry and name rather than converter output order.
        const captureNodes = doc.getElementsByTagNameNS(SAVED_PLACE_NS, "fieldContributors");
        if (captureNodes.length > 0) {
          const captureByWpt = new Map<Element, string | null>();
          for (const captureNode of captureNodes) {
            let ancestor = captureNode.parentElement;
            while (ancestor) {
              if (ancestor.localName === "wpt" && ancestor.namespaceURI === GPX_1_1_NS) {
                if (!captureByWpt.has(ancestor)) {
                  captureByWpt.set(ancestor, captureNode.textContent);
                }
              }
              ancestor = ancestor.parentElement;
            }
          }
          if (captureByWpt.size > 0) {
            const nameByWpt = new Map<Element, string>();
            for (const nameNode of doc.getElementsByTagNameNS(GPX_1_1_NS, "name")) {
              let ancestor = nameNode.parentElement;
              while (ancestor) {
                if (ancestor.localName === "wpt" && ancestor.namespaceURI === GPX_1_1_NS) {
                  if (!nameByWpt.has(ancestor)) {
                    nameByWpt.set(ancestor, nameNode.textContent ?? "");
                  }
                }
                ancestor = ancestor.parentElement;
              }
            }
            const candidatesByKey = new Map<
              string,
              { captures: (string | null | undefined)[]; head: number }
            >();
            for (const wpt of doc.getElementsByTagNameNS(GPX_1_1_NS, "wpt")) {
              const lat = Number(wpt.getAttribute("lat"));
              const lng = Number(wpt.getAttribute("lon"));
              if (Number.isNaN(lat) || Number.isNaN(lng)) continue;
              const name = nameByWpt.get(wpt) ?? "";
              const key = `${lng}\0${lat}\0${name}`;
              const capture = captureByWpt.get(wpt);
              const bucket = candidatesByKey.get(key);
              if (bucket) bucket.captures.push(capture);
              else candidatesByKey.set(key, { captures: [capture], head: 0 });
            }
            for (const feature of features) {
              if (feature.geometry.type !== "Point") continue;
              const [lng, lat] = feature.geometry.coordinates;
              if (
                typeof lng !== "number" ||
                typeof lat !== "number" ||
                Number.isNaN(lng) ||
                Number.isNaN(lat)
              ) {
                continue;
              }
              const rawName = feature.properties?.name;
              if (rawName !== undefined && rawName !== null && typeof rawName !== "string") {
                continue;
              }
              const bucket = candidatesByKey.get(`${lng}\0${lat}\0${rawName ?? ""}`);
              if (!bucket || bucket.head >= bucket.captures.length) continue;
              const capture = bucket.captures[bucket.head++];
              if (capture !== undefined) {
                feature.properties = { ...feature.properties, fieldContributors: capture };
              }
            }
          }
        }
      }
      return validImportedCollection({ type: "FeatureCollection", features })
        ? { type: "FeatureCollection", features: features.map(importedFeature) }
        : null;
    }
  } catch (error) {
    if (error instanceof ImportTooLargeError) throw error;
    return null;
  }
  return null;
}

/** Why a file was not shown, as its message in the `menu` texts. */
export type ImportFailure = "importFailed" | "importTooLarge";

/**
 * Read + parse a File and, on success, show it on the map. Returns what went wrong otherwise.
 */
export async function importGeoFromFile(file: File): Promise<ImportFailure | null> {
  try {
    assertImportSize(file.size);
    const text = decodeImportedText(new Uint8Array(await file.arrayBuffer()));
    const geojson = parseGeoFile(file.name, text);
    if (!geojson) return "importFailed";
    showImportedGeometry({ name: file.name, geojson });
    return null;
  } catch (error) {
    return error instanceof ImportTooLargeError ? "importTooLarge" : "importFailed";
  }
}
