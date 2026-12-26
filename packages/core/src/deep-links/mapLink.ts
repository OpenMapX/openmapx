import type { LngLat } from "../types/geometry";
import { parseCoordinateInput } from "../utils/parseCoordinates";
import { validLngLat } from "./mapLinkParams";

/** What a link to another map says, read without opening it. */
export interface MapLink {
  /** Where the link points, or null when it only names a place. */
  lngLat: LngLat | null;
  /** The name in the link. Without a position these are words to search for. */
  name: string;
  /** The OpenStreetMap element the link is about, as a place id: `osm:way/518071791`. */
  osmId?: string;
}

const LAT_LNG =
  /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)),\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:\(([^\n]*)\))?$/;

/**
 * Reads `lat,lng`, `lat,lng(name)` or any other spelling of a coordinate pair,
 * and takes other text as words to search for. Null when there is no such
 * position or no text.
 */
export function readPlaceText(text: string, name = ""): MapLink | null {
  const trimmed = text.trim();
  const [, latText, lngText, label = ""] = LAT_LNG.exec(trimmed) ?? [];
  if (latText !== undefined && lngText !== undefined) {
    const lat = Number(latText);
    const lng = Number(lngText);
    return validLngLat(lng, lat) ? { lngLat: [lng, lat], name: name || label } : null;
  }
  const written = parseCoordinateInput(trimmed);
  if (written) return { lngLat: written.lngLat, name };
  return trimmed ? { lngLat: null, name: trimmed } : null;
}

/** Google's own hosts in every country, such as `www.google.com` and `maps.google.co.uk`. */
export const GOOGLE_HOST = /^(?:www\.|maps\.)?google\.(?:[a-z]{2,3}|(?:com|co)\.[a-z]{2})$/;

function isGoogleMaps({ hostname, pathname }: URL): boolean {
  return (
    GOOGLE_HOST.test(hostname) && (hostname.startsWith("maps.") || /^\/maps(?:\/|$)/.test(pathname))
  );
}

/** A path segment as text, or null when it is not validly encoded. */
function segmentText(segment: string): string | null {
  try {
    return decodeURIComponent(segment.replaceAll("+", " "));
  } catch {
    return null;
  }
}

function readGoogleLink(url: URL): MapLink | null {
  const query = url.searchParams.get("query") || url.searchParams.get("q");
  if (query) return readPlaceText(query);
  const [, page, segment] = /^\/maps\/(place|search)\/([^/]+)/.exec(url.pathname) ?? [];
  const text = segment === undefined ? "" : segmentText(segment);
  if (text === null) return null;
  const named = readPlaceText(text);
  // The words of a search belong to the search, whatever area it was made in.
  if (page === "search") return named;
  const pin = page && /!3d(-?[\d.]+)!4d(-?[\d.]+)/.exec(url.pathname);
  if (!pin && named?.lngLat) return named;
  // The @ segment is the visible area, close to the place unless the map was moved.
  const at = pin || /\/@([^/,]+),([^/,]+)(?:,|\/|$)/.exec(url.pathname);
  if (at && (page || url.pathname.startsWith("/maps/@")))
    return readPosition(`${at[1]},${at[2]}`, named?.lngLat ? "" : text);
  return named;
}

function readAppleLink({ searchParams }: URL): MapLink | null {
  const query =
    searchParams.get("query") || searchParams.get("q") || searchParams.get("address") || "";
  // The centre of a search is only the area it was made in.
  const at =
    searchParams.get("coordinate") ||
    searchParams.get("ll") ||
    (!query && searchParams.get("center")) ||
    "";
  return LAT_LNG.test(at.trim())
    ? readPosition(at, searchParams.get("name") || query)
    : readPlaceText(query);
}

function readOpenStreetMapLink(url: URL): MapLink | null {
  const lat = url.searchParams.get("mlat");
  const lng = url.searchParams.get("mlon");
  if (lat !== null && lng !== null) return readPosition(`${lat},${lng}`);
  // The visible area says nothing about where an element is.
  const element = /^\/((?:node|way|relation)\/[1-9]\d*)(?:\/|$)/.exec(url.pathname)?.[1];
  if (element) return { lngLat: null, name: "", osmId: `osm:${element}` };
  const view = /[#&]map=[\d.]+\/([+-]?[\d.]+)\/([+-]?[\d.]+)/.exec(url.hash);
  return view && readPosition(`${view[1]},${view[2]}`);
}

/** A position that must be there; other text is not one. */
function readPosition(text: string, name = ""): MapLink | null {
  const place = readPlaceText(text, name);
  return place?.lngLat ? place : null;
}

/** RFC 5870 `geo:lat,lng[,altitude]`, with the `?q=` search or labelled point apps add to it. */
function readGeoUri(url: URL): MapLink | null {
  if (url.host || url.hash) return null;
  const [at = "", ...attributes] = url.pathname.split(";");
  const point = readPosition(at.replace(/^([^,]+,[^,]+),-?[\d.]+$/, "$1"));
  if (!point || attributes.some((v) => v.startsWith("crs=") && v !== "crs=wgs84")) return null;
  const query = url.searchParams.get("q")?.trim();
  return query ? readPlaceText(query) : point;
}

/**
 * Reads the place a `geo:` URI or a Google Maps, Apple Maps or OpenStreetMap
 * link names. Null for any other text and for links that do not carry their
 * place, such as shortened ones: nothing is requested to find out.
 */
export function parseMapLink(text: string): MapLink | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol === "geo:") return readGeoUri(url);
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (url.hostname === "maps.apple.com") return readAppleLink(url);
  if (isGoogleMaps(url)) return readGoogleLink(url);
  if (/^(?:www\.)?openstreetmap\.org$/.test(url.hostname)) return readOpenStreetMapLink(url);
  return null;
}
