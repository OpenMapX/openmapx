import { createHash } from "node:crypto";
import { ZipBuffer } from "node:zlib";

const REPOSITORY = "evansiroky/timezone-boundary-builder";
const RELEASE_API = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
const DOWNLOAD_ROOT = `https://github.com/${REPOSITORY}/releases/download`;
// The "now" dataset groups zones with identical current rules. Include oceans
// so the overlay has no holes over water.
export const ASSET_NAME = "timezones-with-oceans-now.geojson.zip";
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const BOUNDARIES = "combined-with-oceans-now.json";
const RELEASE_URL = new URLPattern(`${DOWNLOAD_ROOT}/:tag(20[0-9]{2}[a-z])/${ASSET_NAME}`);

export async function downloadTimezones(request = fetch) {
  const metadata = await request(RELEASE_API);
  if (!metadata.ok) throw new Error(`Timezone release lookup failed (HTTP ${metadata.status})`);
  const { tag_name, assets } = await metadata.json();
  const asset = assets.find((item) => item.name === ASSET_NAME);
  if (!asset) throw new Error(`release has no ${ASSET_NAME} asset`);

  const release = RELEASE_URL.exec(asset.browser_download_url)?.pathname.groups.tag;
  if (!release || release !== tag_name) throw new Error("Unexpected timezone release URL");
  if (!Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_ARCHIVE_BYTES) {
    throw new Error("Unexpected timezone archive size");
  }

  const response = await request(`${DOWNLOAD_ROOT}/${release}/${ASSET_NAME}`);
  if (!response.ok || !response.body)
    throw new Error(`Timezone download failed (HTTP ${response.status})`);
  const bytes = Buffer.alloc(asset.size);
  let offset = 0;
  for await (const chunk of response.body) {
    if (chunk.length > bytes.length - offset) throw new Error("Timezone archive size mismatch");
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== bytes.length) throw new Error("Timezone archive size mismatch");
  if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== asset.digest) {
    throw new Error("Timezone archive checksum mismatch");
  }

  // Never extract paths supplied by the archive. Only feed this member to mapshaper.
  const entry = new ZipBuffer(bytes).get(BOUNDARIES);
  if (!entry?.isFile) throw new Error(`Archive is missing ${BOUNDARIES}`);
  return { release, geojson: entry.contentSync() };
}
