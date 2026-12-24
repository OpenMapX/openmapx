/**
 * The error a MediaWiki API reports in its answer, if any. It arrives with HTTP
 * 200, so an overloaded search would otherwise read as one that found nothing.
 */
export function mediaWikiError(answer: unknown): (Error & { code?: string }) | undefined {
  const { error } = (answer ?? {}) as { error?: { code?: string } };
  if (!error) return undefined;
  return Object.assign(new Error(`MediaWiki API error: ${error.code ?? "unknown"}`), {
    code: error.code,
  });
}
