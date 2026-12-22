/**
 * MOTIS registers independent clients with distinct endpoints and trip prefixes.
 * Narrow only those known pairs. Unknown providers and shared sources (e.g. the
 * dynamic registry) still require every declared source to be allowed.
 */
export function transitProviderSources(
  integrationId: string,
  providerId: string,
  sources: readonly { sourceId: string }[],
): string[] {
  return sources
    .map(({ sourceId }) => sourceId)
    .filter((sourceId) => {
      if (integrationId !== "transit-motis") return true;
      if (providerId === "transit-motis-local") return sourceId !== "transitous";
      if (providerId === "transit-motis-transitous") return sourceId !== "motis";
      return true;
    });
}
