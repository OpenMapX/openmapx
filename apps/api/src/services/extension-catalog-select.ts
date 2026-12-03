/**
 * Which catalogue entry the store shows for each extension, and whether the
 * version it offers is newer than the installed one. Versions come from
 * catalogues and manifests, so anything that is not a semantic version is
 * never ordered and never offered as newer.
 */
import { compareSemver } from "@openmapx/extension-contracts";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { systemSetting } from "../db/schema";
import { readExtensionPolicy } from "./extension-policy";
import type { ExtensionCatalogEntry } from "./extension-store";

const PRERELEASE_OPT_IN_KEY = "extensions.prereleaseOptIn";

export interface SelectedCatalogEntry extends ExtensionCatalogEntry {
  prereleaseAvailable: boolean;
}

/**
 * One entry per extension, in the order the catalogue first lists it. The
 * pre-release entry is shown only for an extension the administrator opted in,
 * and only while it is newer than the stable entry; with only a pre-release
 * and no opt-in, the extension is not listed.
 */
export function selectCatalogEntries(
  entries: readonly ExtensionCatalogEntry[],
  optedIn: ReadonlySet<string>,
): SelectedCatalogEntry[] {
  const byId = new Map<string, { stable?: ExtensionCatalogEntry; pre?: ExtensionCatalogEntry }>();
  for (const entry of entries) {
    const slot = byId.get(entry.id) ?? {};
    if (entry.prerelease === true) slot.pre ??= entry;
    else slot.stable ??= entry;
    byId.set(entry.id, slot);
  }
  const selected: SelectedCatalogEntry[] = [];
  for (const [id, { stable, pre }] of byId) {
    const chosen = optedIn.has(id) && pre && prereleaseOutranks(pre, stable) ? pre : stable;
    if (chosen) selected.push({ ...chosen, prereleaseAvailable: pre !== undefined });
  }
  return selected;
}

/** An unknown or unreadable version keeps the stable entry. */
function prereleaseOutranks(
  pre: ExtensionCatalogEntry,
  stable: ExtensionCatalogEntry | undefined,
): boolean {
  if (!stable) return true;
  if (pre.version === undefined || stable.version === undefined) return false;
  return (compareSemver(pre.version, stable.version) ?? 0) > 0;
}

/** true: offered is newer. false: same or older. null: unknown, or either is not a semantic version. */
export function hasNewerVersion(offered: string | undefined, installed: string): boolean | null {
  if (offered === undefined) return null;
  const order = compareSemver(offered, installed);
  return order === null ? null : order > 0;
}

/** The extensions whose pre-releases the store offers. */
export async function prereleaseOptIns(): Promise<Set<string>> {
  return new Set((await readExtensionPolicy()).prereleaseOptIn);
}

/**
 * Adds or removes one extension in the opt-in list. The setting row is locked
 * for the read and the write, and created with the default first when absent,
 * so two requests for different extensions cannot lose each other's change.
 */
export async function setPrereleaseOptIn(
  extensionId: string,
  show: boolean,
  userId: string,
): Promise<void> {
  // Loaded here, not with the module: the store reads its selection on every
  // catalogue request and needs nothing of the settings writer and its secrets.
  const { saveSystemSettings } = await import("./settings");
  await db.transaction(async (tx) => {
    await tx
      .insert(systemSetting)
      .values({ key: PRERELEASE_OPT_IN_KEY, value: [] })
      .onConflictDoNothing();
    const [row] = await tx
      .select({ value: systemSetting.value })
      .from(systemSetting)
      .where(eq(systemSetting.key, PRERELEASE_OPT_IN_KEY))
      .for("update");
    const current = Array.isArray(row?.value)
      ? row.value.filter((id): id is string => typeof id === "string")
      : [];
    const next = show
      ? current.includes(extensionId)
        ? current
        : [...current, extensionId]
      : current.filter((id) => id !== extensionId);
    if (next.length === current.length && next.every((id, index) => id === current[index])) return;
    // Nested, saveSystemSettings runs in a savepoint of this transaction and
    // checks the value against the setting's rules.
    await saveSystemSettings(
      [{ key: PRERELEASE_OPT_IN_KEY, value: next }],
      userId,
      tx as unknown as typeof db,
    );
  });
}
