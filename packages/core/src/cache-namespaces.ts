export interface CacheNamespaceCount {
  namespace: string;
  count: number;
}

/** The keys of a pattern, of a namespace as listed, or of an integration named by its id alone. */
export function resolveCachePattern(target: string): string {
  if (target.includes("*")) return target;
  const listed = APP_CACHE_PREFIXES.some((prefix) => target.startsWith(prefix));
  return listed ? `${target}:*` : `int:${target}:*`;
}

/**
 * The first two segments of a key, such as `int:weather` or `cache:places`:
 * whose data it is. What follows differs from entry to entry, so a longer
 * namespace would list single entries.
 */
export function cacheNamespaceForKey(key: string): string {
  return key.split(":", 2).join(":");
}

export function aggregateCacheNamespaces(keys: readonly string[]): CacheNamespaceCount[] {
  const counts = new Map<string, number>();
  for (const key of keys) {
    const namespace = cacheNamespaceForKey(key);
    counts.set(namespace, (counts.get(namespace) ?? 0) + 1);
  }

  return [...counts.entries()]
    .map(([namespace, count]) => ({ namespace, count }))
    .sort((a, b) => b.count - a.count || a.namespace.localeCompare(b.namespace));
}

/** Web cache operations remain confined to these literal application prefixes. */
export const APP_CACHE_PREFIXES = ["int:", "cache:"] as const;
export function isSafeCacheTargetText(value: string): boolean {
  return value.trim().length > 0 && value.length <= 256 && !/\p{Cc}/u.test(value);
}
export function isAppCachePattern(pattern: string): boolean {
  return (
    isSafeCacheTargetText(pattern) &&
    APP_CACHE_PREFIXES.some((prefix) => pattern.startsWith(prefix))
  );
}
