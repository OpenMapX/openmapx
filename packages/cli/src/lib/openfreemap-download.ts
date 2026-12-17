import { constants, statfsSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { sha256File } from "./sha256-file";
import { openLocalPmtiles } from "./tile-pmtiles";

const origin = "https://btrfs.openfreemap.com";
const runId = z.string().regex(/^\d{8}_\d{6}_pt$/);
export const planetRelease = z.object({
  run: runId,
  osmDate: z.iso.date(),
  bytes: z.int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  etag: z.string().regex(/^"[^"\r\n]+"$/),
});
export type PlanetRelease = z.infer<typeof planetRelease>;
const base = (run: string) => `${origin}/areas/planet/${runId.parse(run)}`;
async function small(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, redirect: "error" });
  if (!response.ok || !response.body) throw Error(`OpenFreeMap metadata HTTP ${response.status}`);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 1048576) throw Error("Oversized OpenFreeMap metadata");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString().trim();
}
async function range(
  run: string,
  start: number,
  end: number,
  signal: AbortSignal,
  pin?: PlanetRelease,
) {
  const response = await fetch(base(run) + "/tiles.pmtiles", {
    signal,
    redirect: "error",
    headers: {
      Range: `bytes=${start}-${end}`,
      "Accept-Encoding": "identity",
      ...(pin ? { "If-Match": pin.etag } : {}),
    },
  });
  const content = response.headers.get("content-range");
  const bytes = Number(content?.split("/")[1]);
  const etag = response.headers.get("etag");
  if (
    response.status !== 206 ||
    !response.body ||
    content !== `bytes ${start}-${end}/${bytes}` ||
    (pin && (etag !== pin.etag || bytes !== pin.bytes)) ||
    (response.headers.get("content-encoding") ?? "identity") !== "identity"
  ) {
    await response.body?.cancel();
    throw Error(`Unexpected OpenFreeMap range response (HTTP ${response.status})`);
  }
  return { body: response.body, bytes, etag };
}
export async function resolvePlanetRelease(cancel?: AbortSignal): Promise<PlanetRelease> {
  const timeout = AbortSignal.timeout(60000);
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
  const lines = new Set((await small(origin + "/files.txt", signal)).split(/\r?\n/));
  const run = [...lines]
    .flatMap((line) => {
      const match = /^areas\/planet\/(\d{8}_\d{6}_pt)\/done$/.exec(line);
      return match?.[1] &&
        ["SHA256SUMS", "osm_date", "tiles.pmtiles"].every((name) =>
          lines.has("areas/planet/" + match[1] + "/" + name),
        )
        ? [match[1]]
        : [];
    })
    .sort()
    .at(-1);
  if (!run) throw Error("No complete OpenFreeMap planet");
  const get = (file: string) => small(base(run) + "/" + file, signal);
  const [, osmDate, sums] = await Promise.all([get("done"), get("osm_date"), get("SHA256SUMS")]);
  const entries = sums.split(/\r?\n/).filter((line) => /\s+tiles\.pmtiles$/.test(line));
  if (entries.length !== 1) throw Error("Missing or ambiguous PMTiles checksum");
  const { body, bytes, etag } = await range(run, 0, 0, signal);
  await body.cancel();
  return planetRelease.parse({ run, osmDate, bytes, etag, sha256: entries[0]?.split(/\s+/)[0] });
}
export function availableBytes(root: string) {
  const fs = statfsSync(root);
  return fs.bavail * fs.bsize;
}
export async function downloadPlanet(
  pin: PlanetRelease,
  path: string,
  signal = new AbortController().signal,
) {
  const file = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > pin.bytes)
      throw Error("Invalid OpenFreeMap partial");
    // A killed process may leave an unsynced or torn final range. Every
    // earlier range was synced before starting the next one.
    const block = 64 * 1024 ** 2;
    let start = Math.max(0, Math.floor((stat.size - 1) / block) * block);
    if (availableBytes(dirname(path)) < pin.bytes - stat.size + 5 * 1024 ** 3)
      throw Error("Not enough space for OpenFreeMap plus 5 GiB reserve");
    if (start !== stat.size) await file.truncate(start);
    while (start < pin.bytes) {
      const end = Math.min(start + block, pin.bytes) - 1;
      for (let attempt = 0; ; attempt++) {
        const idle = new AbortController();
        const timeout = setTimeout(() => idle.abort(), 90000);
        try {
          const { body } = await range(
            pin.run,
            start,
            end,
            AbortSignal.any([idle.signal, signal]),
            pin,
          );
          let offset = start;
          for await (const chunk of body) {
            if (offset + chunk.length > end + 1) throw Error("Oversized OpenFreeMap range");
            let pos = 0;
            while (pos < chunk.length) {
              const { bytesWritten } = await file.write(chunk, pos, chunk.length - pos, offset);
              if (!bytesWritten) throw Error("Short OpenFreeMap write");
              offset += bytesWritten;
              pos += bytesWritten;
            }
            timeout.refresh();
          }
          if (offset !== end + 1) throw Error("Incomplete OpenFreeMap range");
          await file.sync();
          start = offset;
          break;
        } catch (error) {
          await file.truncate(start);
          if (
            signal.aborted ||
            attempt >= 2 ||
            (!idle.signal.aborted && !(error instanceof TypeError))
          )
            throw error;
          await delay(1000 * 2 ** attempt, undefined, { signal });
        } finally {
          clearTimeout(timeout);
        }
      }
    }
  } finally {
    await file.close();
  }
  if ((await sha256File(path)) !== pin.sha256)
    throw Error("OpenFreeMap SHA-256 mismatch. Discard the staged download.");
}
export function verifyPlanet(path: string, pin: PlanetRelease) {
  const source = openLocalPmtiles(path);
  try {
    const { header: h, metadata: m } = source;
    const { west, south, east, north } = h.bounds;
    const layers = new Set(
      z
        .array(z.object({ id: z.string() }))
        .parse(m.vector_layers)
        .map((layer) => layer.id),
    );
    const required =
      "aerodrome_label aeroway boundary building housenumber landcover landuse mountain_peak park place poi transportation transportation_name water water_name waterway".split(
        " ",
      );
    if (
      source.stat.size !== pin.bytes ||
      h.tileCompression !== 2 ||
      h.minZoom !== 0 ||
      h.maxZoom !== 14 ||
      west !== -180 ||
      east !== 180 ||
      Math.abs(north - 85.05113) > 0.00001 ||
      Math.abs(south + 85.05113) > 0.00001 ||
      m.name !== "OpenFreeMap" ||
      m.osm_date !== pin.osmDate ||
      !String(m.version).startsWith("3.") ||
      required.some((id) => !layers.has(id))
    )
      throw Error("Incompatible OpenFreeMap planet");
    for (const [z, x, y] of [
      [0, 0, 0],
      [14, 8508, 5489],
      [14, 4824, 6157],
      [14, 14552, 6451],
    ] as const) {
      const data = source.readCompressed(z, x, y);
      if (!data || !gunzipSync(data, { maxOutputLength: 16777216 }).length)
        throw Error("Missing OpenFreeMap sample tile");
    }
  } finally {
    source.close();
  }
}
