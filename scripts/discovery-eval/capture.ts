/** Provenance for filtered API recordings; never represents raw upstream data. */
export function captureMetadata(
  api: string,
  revision: string | null,
  now = new Date(),
  workingTreeDirty = false,
) {
  let base: URL;
  try {
    base = new URL(api);
  } catch {
    throw new Error(
      "Capture API base must be a public HTTP(S) URL without credentials or parameters",
    );
  }
  if (
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    // Do not include the input: rejected URLs can contain secrets.
    throw new Error(
      "Capture API base must be a public HTTP(S) URL without credentials or parameters",
    );
  }
  return {
    protocolVersion: 1 as const,
    layer: "adapted-api" as const,
    representation: "selected-fields" as const,
    recordedAt: now.toISOString(),
    captureCodeRevision: revision,
    captureWorkingTreeDirty: workingTreeDirty,
    apiOrigin: base.origin,
    deploymentRevision: null,
    sourceRevisions: null,
    upstreamPayloadCaptured: false,
  };
}

// Keep ranking evidence and shortcut identities. Omit provider receipts, photos
// and other details the offline ranking evaluation never reads.
const RANKING_FIELDS = new Set([
  "id",
  "ids",
  "label",
  "sublabel",
  "coordinates",
  "type",
  "rawCategory",
  "searchMatch",
  "importance",
  "fame",
  "provider",
  "providerRank",
  "brandPresence",
]);

/** Preserve only the structured components and identity needed to check an
 * address. No receipt, contact details, inferred entrance or raw response. */
export function captureSuggestion(row: object) {
  const selected = Object.fromEntries(
    Object.entries(row).filter(([field]) => RANKING_FIELDS.has(field)),
  );
  if (!("addressEvidence" in row)) return selected;
  const evidence = row.addressEvidence;
  if (!evidence || typeof evidence !== "object") return selected;
  if (!("components" in evidence && "source" in evidence && "method" in evidence)) return selected;
  const { components, source, method } = evidence;
  if (
    !components ||
    typeof components !== "object" ||
    typeof source !== "string" ||
    typeof method !== "string"
  )
    return selected;
  const parts = Object.fromEntries(
    Object.entries(components).filter(
      ([key, value]) =>
        (key === "road" || key === "house_number") && typeof value === "string" && value.trim(),
    ),
  );
  if (Object.keys(parts).length) {
    selected.addressEvidence = {
      source,
      method,
      components: parts,
      ...("recordId" in evidence && typeof evidence.recordId === "string"
        ? { recordId: evidence.recordId }
        : {}),
    };
  }
  return selected;
}
