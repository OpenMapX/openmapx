import { z } from "zod";
import { PRODUCT_VERSION_PATTERN } from "./release-selection";

const version = z
  .string()
  .max(128)
  .refine((value) => PRODUCT_VERSION_PATTERN.test(`v${value}`));
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identity = z.strictObject({ version, manifestSha256: digest });
const origins = z.array(version).refine((values) => new Set(values).size === values.length);
const entry = identity.extend({ upgradeOrigins: origins });

function precedes(left: string, right: string) {
  const parts = (id: string) => {
    const [, year, month, patch, channel, number] = PRODUCT_VERSION_PATTERN.exec(`v${id}`) ?? [];
    return [
      BigInt(year ?? 0),
      BigInt(month ?? 0),
      BigInt(patch ?? 0),
      BigInt(["alpha", "beta", "rc", "stable"].indexOf(channel ?? "stable")),
      BigInt(number ?? 0),
    ];
  };
  const b = parts(right);
  for (const [i, n] of parts(left).entries()) {
    const m = b[i];
    if (m !== undefined && n !== m) return n < m;
  }
  return false;
}

// A history entry is a hint for choosing the next check. Only the destination
// manifest can grant a direct edge, and it must identify the installed bytes.
export const releaseHistorySchema = z
  .looseObject({
    version,
    migrationCount: z.number().int().min(2),
    migrationLockSha256: digest,
    upgradeOrigins: origins,
    upgradeHistory: z.array(entry),
    promotedFrom: identity.optional(),
  })
  .refine((value) => {
    const seen = new Map<string, string>();
    let previous: string | undefined;
    let previousBeta: string | undefined;
    for (const row of [...value.upgradeHistory, value]) {
      if (previous && !precedes(previous, row.version)) return false;
      if (!row.upgradeOrigins.every((id) => seen.has(id))) return false;
      if (row.version.includes("-beta.")) {
        if (previousBeta && !row.upgradeOrigins.includes(previousBeta)) return false;
        previousBeta = row.version;
      }
      previous = row.version;
      if (typeof row.manifestSha256 === "string") seen.set(row.version, row.manifestSha256);
    }
    const source = value.promotedFrom;
    return (
      !source ||
      (!value.version.includes("-") &&
        source.version.startsWith(`${value.version}-`) &&
        seen.get(source.version) === source.manifestSha256)
    );
  });

export type ReleaseHistory = z.infer<typeof releaseHistorySchema>;

// The rows are in publication order and refer only to earlier releases. For
// equal distances prefer the earliest first hop regardless of origin order.
export function firstUpgradeHop(history: ReleaseHistory, installed: string): string | undefined {
  const reachable = new Map<string, { distance: number; first: number }>();
  reachable.set(installed, { distance: 0, first: -1 });
  for (const [i, row] of [...history.upgradeHistory, history].entries()) {
    if (row.version === installed) continue;
    let best: { distance: number; first: number } | undefined;
    for (const id of row.upgradeOrigins) {
      const via = reachable.get(id);
      if (!via) continue;
      const distance = via.distance + 1;
      const first = via.distance === 0 ? i : via.first;
      if (!best || distance < best.distance || (distance === best.distance && first < best.first))
        best = { distance, first };
    }
    if (best) reachable.set(row.version, best);
  }
  const path = reachable.get(history.version);
  return path && history.upgradeHistory[path.first]?.version;
}
