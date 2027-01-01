import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isDisplayablePhoto, type PlacePhoto } from "@openmapx/core";
import { type CameraProvider, matchesMediaHost } from "@openmapx/integration-framework";
import {
  hostedSourceAllowed,
  providerActive,
  providerNamespace,
  providerPolicyInstalled,
} from "../services/provider-access";
import { cameraApprovalId } from "../services/provider-policy";

/**
 * Static upstream hostname patterns for the image proxy and place photos.
 * Prevents abuse by only allowing known photo-source domains. Camera stills
 * are admitted separately, through the hosts their live sources declare.
 */
const ALLOWED_HOSTS = [
  // Wikimedia Commons
  "upload.wikimedia.org",
  "commons.wikimedia.org",
  // Mapillary (CDN uses regional subdomains like scontent-fra5-2.xx.fbcdn.net)
  "images.mapillary.com",
  // Mapillary's own CDN host, used as the thumbnail fallback when the API
  // doesn't return a `thumb_*_url`. Proxying it keeps the fallback server-side.
  "scontent.mapillary.com",
  // Mapillary's image CDN is served from Facebook's `xx.fbcdn.net`
  // infrastructure. We deliberately do NOT allow `fbcdn.net` wholesale:
  // that would whitelist arbitrary Facebook-hosted user content. Only
  // `xx.fbcdn.net` itself and its subdomains are matched here (in
  // practice Mapillary serves from regional subdomains like
  // `scontent-fra5-2.xx.fbcdn.net`).
  "xx.fbcdn.net",
  // Flickr
  "live.staticflickr.com",
  // Panoramax
  "api.panoramax.xyz",
  "panoramax.openstreetmap.fr",
  // OpenStreetMap / other
  "openstreetmap.org", // OAuth/profile avatars and other OSM-hosted user images
  "tile.openstreetmap.org",
  // Gravatar: OSM serves a user's avatar from Gravatar when they enable it,
  // so `user.img.href` is a `*.gravatar.com` URL (www/secure/CDN subdomains).
  "gravatar.com",
  // Entur Mobility branding/vehicle assets exposed by the server-side provider.
  "api.entur.io",
  // Mangrove review photos. Passive thumbnail loads should not expose the
  // viewer's IP address to Mangrove's file host.
  "files.mangrove.reviews",
];

/**
 * True only when `hostname` exactly matches a static allowlisted host or is a
 * subdomain of one (the leading `.` in `endsWith` enforces the label boundary,
 * so `upload.wikimedia.org.attacker.com` and `xupload.wikimedia.org` are
 * rejected). Place photos use this list alone: a camera operator's host is
 * no source of place photos.
 */
export function isStaticImageHost(hostname: string): boolean {
  // Commons image thumbnails use this one host. Do not admit its subdomains.
  if (hostname === "thumb.wikimedia.org") return true;
  // OpenStreetMap serves uploaded user avatars from a dedicated S3 bucket. The
  // Active Storage redirect URL we store (on `www.openstreetmap.org`, already
  // allowlisted) 302s to a virtual-hosted bucket URL whose region/dualstack
  // form varies (e.g. `openstreetmap-user-avatars.s3.dualstack.eu-west-1.
  // amazonaws.com`). Match that one bucket by its exact leftmost label, anchored
  // under `.amazonaws.com`, so OSM avatars load without opening the rest of
  // `*.amazonaws.com` (which the allowlist deliberately excludes).
  if (
    hostname.split(".")[0] === "openstreetmap-user-avatars" &&
    hostname.endsWith(".amazonaws.com")
  )
    return true;
  return ALLOWED_HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`));
}

export interface CameraMediaSource {
  owner?: MediaHostDeclarer;
  sourceId: string;
  mediaHosts: readonly string[];
}

/**
 * The live data sources that declare camera image hosts. Nothing else ever
 * enters the camera allowlist: app.ts replaces this from the integration
 * registry whenever the source set changes, and until then it is empty.
 */
let cameraMediaSources: readonly CameraMediaSource[] = [];

const NO_GATED_SOURCES: ReadonlySet<string> = new Set();

/**
 * Source ids the operator's data-use policy disallows. Read on every check,
 * so a policy change takes effect with the policy's own refresh. Injected by
 * app.ts to keep this module free of the policy service and its database.
 */
let gatedSourceIds: () => ReadonlySet<string> = () => NO_GATED_SOURCES;

export function setCameraMediaSources(sources: readonly CameraMediaSource[]): void {
  cameraMediaSources = sources.map((s) => ({
    ...s,
    mediaHosts: [...s.mediaHosts],
  }));
}

export function setGatedImageSourceResolver(resolve: () => ReadonlySet<string>): void {
  gatedSourceIds = resolve;
}

interface MediaHostDeclarer {
  id: string;
  providers: ReadonlyMap<string, unknown[]>;
  enabled: boolean;
  manifest: {
    dataSources?: ReadonlyArray<{ sourceId: string; mediaHosts?: readonly string[] }>;
  };
}

/** Every enabled integration's live data sources that declare media hosts. */
export function cameraMediaSourcesOf(
  integrations: Iterable<MediaHostDeclarer>,
): CameraMediaSource[] {
  const sources: CameraMediaSource[] = [];
  for (const integration of integrations) {
    if (!integration.enabled) continue;
    for (const { sourceId, mediaHosts } of integration.manifest.dataSources ?? []) {
      if (mediaHosts && mediaHosts.length > 0)
        sources.push({ sourceId, mediaHosts, owner: integration });
    }
  }
  return sources;
}

// A fragment is a lookup key, never permission to fetch. It stays off the publisher's URL.
function admittedCameraSource(url: URL) {
  const gated = gatedSourceIds();
  const reference = new URLSearchParams(url.hash.slice(1));
  const sourceId = reference.get("source");
  const installed = providerPolicyInstalled();
  return cameraMediaSources.find(
    (source) =>
      !gated.has(source.sourceId) &&
      (installed
        ? source.sourceId === sourceId &&
          reference.has("camera") &&
          reference.has("view") &&
          source.owner?.enabled &&
          providerActive(source.owner.id) &&
          hostedSourceAllowed(sourceId) &&
          hostedSourceAllowed(cameraApprovalId(sourceId), true)
        : !source.owner && !url.hash) &&
      matchesMediaHost(url, source.mediaHosts),
  );
}

/** Ask only the declaring integration, bypassing cached search and detail responses. */
export async function currentCameraStill(url: URL): Promise<boolean> {
  const source = admittedCameraSource(url);
  const providers = source?.owner?.providers.get("cameras") as CameraProvider[] | undefined;
  const reference = new URLSearchParams(url.hash.slice(1));
  const id = reference.get("camera");
  const key = reference.get("view");
  if (!id || !key || !source || providers?.length !== 1 || !providers[0]) return false;
  try {
    const camera = await providers[0].getCamera(id, { excludedSourceIds: [...gatedSourceIds()] });
    if (camera?.id !== id || !camera.sources.includes(source.sourceId)) return false;
    const view = camera.views.find((candidate) => candidate.key === key);
    return (
      view?.imageRedistribution === "allowed" &&
      view.stale === false &&
      (view.imageUrl ?? view.thumbnailUrl) === url.href &&
      source === admittedCameraSource(url)
    );
  } catch {
    return false;
  }
}

/**
 * True when `url` is admitted only through a camera source's declared media
 * hosts. Such a still changes every few minutes, so it is sent uncached.
 */
export function isCameraHost(url: URL): boolean {
  return !isStaticImageHost(url.hostname) && !!admittedCameraSource(url);
}

/** The approval an integration's Commons files need where it is not the general one. */
const COMMONS_APPROVAL: Readonly<Record<string, string>> = {
  "photos-wikimedia": "wikimedia",
  // Brand logos, approved apart from photos of a place.
  "poi-search": "wikimedia-commons-logos",
};

// Only trusted integrations can issue a photo reference. The host checks both
// its real owner and the specific product, including on shared CDNs.
function photoSource(owner: string, url: URL): string | null {
  if (
    !providerActive(owner) ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password
  )
    return null;
  const host = url.hostname;
  switch (owner) {
    case "photos":
    case "photos-wikimedia":
    case "knowledge-wikipedia":
    case "knowledge-wikidata":
    case "poi-search":
      return (host === "upload.wikimedia.org" || host === "thumb.wikimedia.org") &&
        url.pathname.startsWith("/wikipedia/commons/") &&
        hostedSourceAllowed(COMMONS_APPROVAL[owner] ?? "wikimedia-commons", true) &&
        hostedSourceAllowed("wikimedia-commons")
        ? "wikimedia-commons"
        : null;
    case "reviews-mangrove":
      return host === "files.mangrove.reviews" &&
        !url.search &&
        /^\/[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,255}$/.test(url.pathname) &&
        hostedSourceAllowed("mangrove", true)
        ? "mangrove"
        : null;
    case "photos-flickr":
      return host === "live.staticflickr.com" && hostedSourceAllowed("flickr", true)
        ? "flickr"
        : null;
    case "photos-mapillary":
      return (host === "images.mapillary.com" ||
        host === "scontent.mapillary.com" ||
        host === "xx.fbcdn.net" ||
        host.endsWith(".xx.fbcdn.net")) &&
        hostedSourceAllowed("mapillary", true)
        ? "mapillary"
        : null;
    case "photos-panoramax":
      return isPanoramaxPictureRequest(url) && hostedSourceAllowed("panoramax", true)
        ? "panoramax"
        : null;
    default:
      return null;
  }
}

// The browser's proxy builder encodes the complete href. A fragment keeps
// the reference out of the publisher's URL, including direct navigation.
const mediaSecret = process.env.BETTER_AUTH_SECRET || randomBytes(32);
const referenceLifetime = 15 * 60_000;
function signature(url: URL, owner: string, expiry: string) {
  return createHmac("sha256", mediaSecret)
    .update(
      JSON.stringify([
        "place-photo-v1",
        providerNamespace(),
        owner,
        expiry,
        url.href.split("#")[0],
      ]),
    )
    .digest("base64url");
}

function signImage(url: URL, owner: string, expiry: string): string {
  url.hash = `omx=${owner}.${expiry}.${signature(url, owner, expiry)}`;
  return url.href;
}

/** Only verified review results and successful uploads receive a display reference. */
export function mangrovePreview(src: string): string | undefined {
  if (!providerPolicyInstalled() || !hostedSourceAllowed("media")) return;
  const url = URL.parse(src);
  if (!url || url.hash || photoSource("reviews-mangrove", url) !== "mangrove") return;
  return signImage(url, "reviews-mangrove", String(Date.now() + referenceLifetime));
}

function verifiedOwner(url: URL, cached = false): string | null {
  const match = /^#omx=([a-z-]+)\.(\d{13})\.([a-zA-Z0-9_-]{43})$/.exec(url.hash);
  if (!match) return null;
  const [, owner, expiry, proof] = match;
  if (!owner || !expiry || !proof || (!cached && Number(expiry) <= Date.now())) return null;
  if (!timingSafeEqual(Buffer.from(proof), Buffer.from(signature(url, owner, expiry)))) return null;
  return photoSource(owner, url) ? owner : null;
}

/**
 * Capture exact items before provider results merge. Only a signed item in
 * the current policy's server cache can be renewed without its original owner.
 */
export function projectPhoto(photo: PlacePhoto, owner?: string): PlacePhoto | null {
  if (!providerPolicyInstalled()) return photo;
  if (
    !hostedSourceAllowed("media") ||
    !isDisplayablePhoto(photo) ||
    !photo.contributors?.some((c) => c.sourceId === photo.source) ||
    photo.contributors.some((c) => !hostedSourceAllowed(c.sourceId))
  )
    return null;
  const expiry = String(Date.now() + referenceLifetime);
  function bind(raw: string) {
    const url = URL.parse(raw);
    if (!url) return null;
    const producer = owner ?? verifiedOwner(url, true);
    if (!producer || photoSource(producer, url) !== photo.source) return null;
    return signImage(url, producer, expiry);
  }
  const url = bind(photo.url);
  if (!url) return null;
  const thumbnailUrl = photo.thumbnailUrl ? (bind(photo.thumbnailUrl) ?? undefined) : undefined;
  return { ...photo, url, thumbnailUrl };
}

/** A camera redirect must stay within one currently admitted source. */
export function cameraRedirectAllowed(from: URL, to: URL) {
  const source = admittedCameraSource(from);
  return (
    !!source &&
    !isStaticImageHost(from.hostname) &&
    isAllowedHost(from) &&
    to.protocol === "https:" &&
    !to.hash &&
    !isStaticImageHost(to.hostname) &&
    matchesMediaHost(to, source.mediaHosts)
  );
}

export function isAllowedHost(url: URL): boolean {
  if (providerPolicyInstalled()) {
    if (
      !hostedSourceAllowed("media") ||
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password
    )
      return false;
    if (isStaticImageHost(url.hostname)) return verifiedOwner(url) !== null;
    return !!admittedCameraSource(url);
  }
  return isStaticImageHost(url.hostname) || !!admittedCameraSource(url);
}

/**
 * Panoramax catalogues whose per-picture image endpoint may send the proxy on
 * to the federated instance, or that instance's storage bucket, holding the
 * file. The federation adds instances and buckets without notice, so they
 * cannot be listed here; the catalogue decides where a picture lives.
 */
const PANORAMAX_CATALOGUE_HOSTS: ReadonlySet<string> = new Set([
  "api.panoramax.xyz",
  "panoramax.openstreetmap.fr",
]);

/** `/api/pictures/<uuid>/<size>.jpg`, the endpoint every Panoramax instance serves. */
const PANORAMAX_PICTURE_PATH =
  /^\/api\/pictures\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(?:thumb|sd|hd)\.jpg$/i;

/** True for a request to an allowlisted Panoramax catalogue's per-picture endpoint. */
export function isPanoramaxPictureRequest(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    PANORAMAX_CATALOGUE_HOSTS.has(url.hostname) &&
    PANORAMAX_PICTURE_PATH.test(url.pathname)
  );
}

/** Redirects a picture may take to reach its file: catalogue → instance → file. */
const MAX_PANORAMAX_REDIRECTS = 2;

/**
 * Redirects for a catalogue picture, or null for other requests. The running
 * host also requires a signed reference and a known delivery destination.
 *
 * Panoramax sends a picture at most two redirects: the catalogue's endpoint to
 * the instance holding it (a file, or that instance's own per-picture
 * endpoint), and that endpoint to its storage bucket. The returned check is
 * stateful and must see every redirect of the request in order. It admits the
 * first only from the requested catalogue URL, the second only from a
 * per-picture endpoint, and nothing after that; each target must be HTTPS on
 * the default port. Every hop still connects only to public addresses, and the
 * response must still be a bounded image.
 */
export function panoramaxRedirectPolicy(
  request: URL,
): ((next: URL, previous: URL | undefined) => boolean) | null {
  if (!isPanoramaxPictureRequest(request)) return null;
  const signed = providerPolicyInstalled();
  if (signed && verifiedOwner(request) !== "photos-panoramax") return null;
  const original = new URL(request);
  original.hash = "";
  let redirects = 0;
  return (next, previous) => {
    redirects += 1;
    if (redirects > MAX_PANORAMAX_REDIRECTS || previous === undefined) return false;
    const fromPictureEndpoint =
      previous.protocol === "https:" && PANORAMAX_PICTURE_PATH.test(previous.pathname);
    const fromRequest = previous.href === original.href;
    if (redirects === 1 ? !fromRequest : !fromPictureEndpoint) return false;
    if (next.protocol !== "https:" || next.port || next.username || next.password || next.hash)
      return false;
    if (!signed) return true;
    // A catalogue signature covers only this picture and known delivery hosts.
    // Unknown federation members require their own review.
    if (verifiedOwner(request) !== "photos-panoramax") return false;
    return (
      (next.hostname === "panoramax.ign.fr" && next.pathname === original.pathname) ||
      (next.hostname === "panoramax-storage-public-fast.s3.gra.perf.cloud.ovh.net" &&
        next.pathname.startsWith("/derivates/")) ||
      (next.hostname === "panoramax.mapcomplete.org" && next.pathname.startsWith("/derivatives/"))
    );
  };
}
