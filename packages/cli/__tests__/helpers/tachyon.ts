import { createHash } from "node:crypto";
import { vi } from "vitest";
export const date = "2026-12-13";
export function shard(cc: string, version = 4, extra: string[] = [], rev = 2) {
  const meta = Buffer.from(
    JSON.stringify({
      cc,
      rev,
      data_date: date,
      entries: 100,
      sources: ["OpenStreetMap (ODbL) via a Photon dump", ...extra],
    }),
  );
  const head = Buffer.alloc(40);
  head.write("TACHYON");
  head[7] = version;
  [1, 1, 40, meta.length].forEach((value, i) => {
    head.writeBigUInt64LE(BigInt(value), 8 + i * 8);
  });
  return Buffer.concat([head, meta]);
}

export function registry(
  files: Record<string, Buffer>,
  corrupt?: string,
  downloading?: () => void,
) {
  const blobs = new Map<string, Buffer>();
  function store(file: Buffer) {
    const sha = createHash("sha256").update(file).digest("hex");
    blobs.set(sha, file);
    return sha;
  }
  const shards = Object.fromEntries(
    Object.entries(files).map(([code, file]) => {
      const sha256 = store(file);
      if (code === corrupt) blobs.set(sha256, Buffer.alloc(file.length));
      return [
        code,
        { data_date: date, files: [{ name: `${code}.idx`, bytes: file.length, sha256 }] },
      ];
    }),
  );
  const catalog = Buffer.from(JSON.stringify({ format: "v4", shards }));
  const layer = {
    digest: `sha256:${store(catalog)}`,
    size: catalog.length,
    annotations: { "org.opencontainers.image.title": "shards.json" },
  };
  const transfers: Buffer[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    if (url.includes("/token?")) return Response.json({ token: "anonymous" });
    if (url.endsWith("/manifests/v4-index")) return Response.json({ layers: [layer] });
    const bytes = blobs.get(url.slice(-64));
    if (!bytes) throw Error("Unexpected request");
    if (bytes !== catalog) {
      downloading?.();
      transfers.push(bytes);
    }
    return new Response(new Uint8Array(bytes));
  });
  return transfers;
}
