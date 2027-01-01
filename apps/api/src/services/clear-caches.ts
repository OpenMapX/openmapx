import { redis } from "../redis";
import { APP_CACHE_PREFIXES } from "../utils/cache-policy";
import { cacheInvalidation } from "./cache-invalidation";

/** Every answer this application keeps. All of them can be made again. */
export const APP_CACHE_GLOBS = APP_CACHE_PREFIXES.map((prefix) => `${prefix}*`);
export const SCAN_COUNT = 500;
const UNLINK_BATCH = 500;
type RedisClient = NonNullable<typeof redis>;

/** Consume each SCAN page before requesting the next; never retain the full key list. */
export async function scanPattern(
  client: RedisClient,
  match: string,
  remove: boolean,
): Promise<number> {
  let count = 0;
  const stream = client.scanStream({ match, count: SCAN_COUNT });
  for await (const page of stream as AsyncIterable<string[]>) {
    for (let offset = 0; offset < page.length; offset += UNLINK_BATCH) {
      const batch = page
        .slice(offset, offset + UNLINK_BATCH)
        .filter((key) => APP_CACHE_PREFIXES.some((prefix) => key.startsWith(prefix)));
      count += remove && batch.length ? await client.unlink(...batch) : batch.length;
    }
  }
  return count;
}

/** Forgets what the patterns name, here and in every other API process, and what is being fetched for it. */
export const clearCaches = (patterns: readonly string[]) =>
  cacheInvalidation.invalidate([...patterns], async () => {
    let deleted = 0;
    if (redis) for (const pattern of patterns) deleted += await scanPattern(redis, pattern, true);
    return { deleted, patterns: [...patterns] };
  });
