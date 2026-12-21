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
