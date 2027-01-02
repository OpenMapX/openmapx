import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isDisplayablePhoto, type PlacePhoto } from "@openmapx/core";
import { type CameraProvider, matchesMediaHost } from "@openmapx/integration-framework";
import {
  deniedSources,
  onlineAllowed,
  providerActive,
  providerNamespace,
  sourceAllowed,
} from "../services/provider-access";

/**
 * Hosts of the account pictures that sign-in providers supply. A visitor
 * could name any address on them, so the list stays short. Every other image
 * needs a reference from the integration that returned it, or belongs to a
 * camera source that declares its hosts.
 */
const ACCOUNT_PICTURE_HOSTS = [
  // OpenStreetMap serves a user's picture from Gravatar when they enable it.
  "gravatar.com",
  "images.mapillary.com",
  // Mapillary's image CDN runs on Facebook's `xx.fbcdn.net`, in practice on
  // regional subdomains like `scontent-fra5-2.xx.fbcdn.net`. `fbcdn.net` as a
  // whole would admit arbitrary Facebook-hosted user content.
  "xx.fbcdn.net",
];

/**
 * True only when `hostname` is OpenStreetMap's website (never its tile or API
 * servers), or exactly matches a listed host or is a subdomain of one (the
 * leading `.` in `endsWith` enforces the label boundary, so
 * `gravatar.com.attacker.com` and `xgravatar.com` are rejected).
 */
export function isAccountPictureHost(hostname: string): boolean {
  if (hostname === "www.openstreetmap.org" || hostname === "openstreetmap.org") return true;
  // OpenStreetMap serves uploaded pictures from a dedicated S3 bucket. The
  // redirect URL we store (on `www.openstreetmap.org`) leads to a bucket URL
  // whose region form varies (e.g. `openstreetmap-user-avatars.s3.dualstack.
  // eu-west-1.amazonaws.com`). Match that one bucket by its exact leftmost
  // label, without opening the rest of `*.amazonaws.com`.
  if (
    hostname.split(".")[0] === "openstreetmap-user-avatars" &&
    hostname.endsWith(".amazonaws.com")
  )
    return true;
  return ACCOUNT_PICTURE_HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`));
}

/** An ordinary public image address: HTTPS on its default port, without credentials. */
function isImageUrl(url: URL): boolean {
  return url.protocol === "https:" && !url.port && !url.username && !url.password;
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

export function setCameraMediaSources(sources: readonly CameraMediaSource[]): void {
  cameraMediaSources = sources.map((s) => ({
    ...s,
    mediaHosts: [...s.mediaHosts],
  }));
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
function admittedCameraSource(url: URL): CameraMediaSource | undefined {
  const reference = new URLSearchParams(url.hash.slice(1));
  return cameraMediaSources.find(
    ({ sourceId, mediaHosts, owner }) =>
      sourceAllowed(sourceId) &&
      (owner
        ? reference.get("source") === sourceId &&
          reference.has("camera") &&
          reference.has("view") &&
          owner.enabled &&
          providerActive(owner.id)
        : !url.hash) &&
      matchesMediaHost(url, mediaHosts),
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
    const camera = await providers[0].getCamera(id, { excludedSourceIds: [...deniedSources()] });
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
 * True when `url` is admitted through a camera source's declared media
 * hosts. Such a still changes every few minutes, so it is sent uncached.
 */
export function isCameraHost(url: URL): boolean {
  return admittedCameraSource(url) !== undefined;
}

/** A camera redirect must stay within one currently admitted source. */
function cameraRedirectAllowed(from: URL, to: URL): boolean {
  const source = admittedCameraSource(from);
  return !!source && !to.hash && matchesMediaHost(to, source.mediaHosts);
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

/**
 * A short-lived reference with which the image proxy serves one image that
 * `owner` returned. Visitors cannot make one, so they cannot use the proxy to
 * fetch an address of their choice. An integration that passes on addresses
 * its users wrote has to check them first.
 */
export function signImage(src: string, owner: string): string | undefined {
  const url = URL.parse(src);
  if (!url || url.hash || !isImageUrl(url) || !providerActive(owner)) return;
  const expiry = String(Date.now() + referenceLifetime);
  url.hash = `omx=${owner}.${expiry}.${signature(url, owner, expiry)}`;
  return url.href;
}

function verifiedOwner(url: URL, cached = false): string | null {
  const match = /^#omx=([a-z0-9-]+)\.(\d{13})\.([a-zA-Z0-9_-]{43})$/.exec(url.hash);
  if (!match) return null;
  const [, owner, expiry, proof] = match;
  if (!owner || !expiry || !proof || (!cached && Number(expiry) <= Date.now())) return null;
  if (!timingSafeEqual(Buffer.from(proof), Buffer.from(signature(url, owner, expiry)))) return null;
  return isImageUrl(url) && providerActive(owner) ? owner : null;
}

/**
 * Capture exact items before provider results merge. Only a signed item in
 * the current policy's server cache can be renewed without its original owner.
 */
export function projectPhoto(photo: PlacePhoto, owner?: string): PlacePhoto | null {
  if (
    !isDisplayablePhoto(photo) ||
    !photo.contributors?.some((c) => c.sourceId === photo.source) ||
    photo.contributors.some((c) => !sourceAllowed(c.sourceId))
  )
    return null;
  function bind(raw: string) {
    const url = URL.parse(raw);
    if (!url) return;
    const producer = owner ?? verifiedOwner(url, true);
    url.hash = "";
    return producer ? signImage(url.href, producer) : undefined;
  }
  const url = bind(photo.url);
  if (!url) return null;
  const thumbnailUrl = photo.thumbnailUrl ? bind(photo.thumbnailUrl) : undefined;
  return { ...photo, url, thumbnailUrl };
}

/** Whether the proxy serves `url` to a visitor. */
export function isAllowedImage(url: URL): boolean {
  if (!onlineAllowed() || !isImageUrl(url)) return false;
  return verifiedOwner(url) !== null || isAccountPictureHost(url.hostname) || isCameraHost(url);
}

/**
 * Whether an admitted image may redirect to `next`. Providers move pictures
 * between their own storage hosts without notice, so an integration's image
 * may lead to any public HTTPS host. The proxy still connects to public
 * addresses only and serves nothing but a bounded image.
 */
export function imageRedirectAllowed(request: URL, next: URL): boolean {
  if (!isAllowedImage(request) || !isImageUrl(next)) return false;
  if (verifiedOwner(request) !== null) return true;
  return isAccountPictureHost(request.hostname)
    ? isAccountPictureHost(next.hostname)
    : cameraRedirectAllowed(request, next);
}
