import type { AdminPlatformPreview } from "@openmapx/core/api-contracts";
export type PlatformScope = "deployment" | "retention";
export type PlatformFieldName = keyof AdminPlatformPreview["values"];
export type PlatformConfigurationValue = AdminPlatformPreview["configuration"];
export type PlatformDraft = Partial<
  Record<PlatformFieldName, PlatformConfigurationValue[PlatformFieldName] | null>
>;
export const PLATFORM_SCOPE_FIELDS = {
  deployment: ["domain", "acmeEmail", "defaultRegion"],
  retention: ["backupRetentionDays", "backupRecipients"],
} as const satisfies Record<PlatformScope, readonly PlatformFieldName[]>;
export const PLATFORM_SCOPE_HREF = {
  deployment: "/admin/system/deployment",
  retention: "/admin/system/backups",
} as const satisfies Record<PlatformScope, string>;
export function buildPlatformCandidate(
  baseline: PlatformConfigurationValue,
  edits: PlatformDraft,
  scope: PlatformScope,
): PlatformConfigurationValue {
  const candidate = { ...baseline };
  for (const key of PLATFORM_SCOPE_FIELDS[scope])
    if (Object.hasOwn(edits, key) && edits[key] != null)
      Object.assign(candidate, { [key]: edits[key] });
  return candidate;
}
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const keys = (...records: object[]) => new Set(records.flatMap((record) => Object.keys(record)));
/**
 * Every field outside the scope keeps its captured value, source and configuration, even if the
 * server normalizes input or reports a field this page does not know. A preview that would also
 * select a release is never in scope: release selection belongs to the host operator.
 */
export function platformPreviewWithinScope(
  preview: AdminPlatformPreview,
  baseline: Pick<AdminPlatformPreview, "configuration" | "values" | "sources">,
  candidate: PlatformConfigurationValue,
  scope: PlatformScope,
): boolean {
  const fields: readonly string[] = PLATFORM_SCOPE_FIELDS[scope];
  const at = (record: object, key: string) => (record as Record<string, unknown>)[key];
  for (const key of keys(baseline.values, baseline.sources, preview.values, preview.sources)) {
    if (fields.includes(key)) continue;
    if (
      !equal(at(preview.values, key), at(baseline.values, key)) ||
      !equal(at(preview.sources, key), at(baseline.sources, key))
    )
      return false;
  }
  for (const key of keys(candidate, preview.configuration))
    if (!fields.includes(key) && !equal(at(preview.configuration, key), at(candidate, key)))
      return false;
  if (scope !== "deployment" && preview.oldOrigin !== preview.newOrigin) return false;
  if ((preview as { release?: unknown }).release !== undefined) return false;
  return true;
}
