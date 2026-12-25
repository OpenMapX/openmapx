import { ensureOfflinePackageRuntime } from "../offlineAreas/runtime";
import { deleteOrphanedNames, OfflineNameIndex } from "./nameIndex";

export { deleteStoredNames, type OfflineNameIndex, type PrepareProgress } from "./nameIndex";
export { type FoundNames, searchNames } from "./searchNames";

type Resolver = NonNullable<Awaited<ReturnType<typeof ensureOfflinePackageRuntime>>>;

let opened: { resolver: Resolver; index: OfflineNameIndex } | undefined;

/** The names in this device's downloaded areas, or undefined when it has none. */
export async function openOfflineNames(): Promise<OfflineNameIndex | undefined> {
  const resolver = await ensureOfflinePackageRuntime();
  const packageIds = resolver?.compatiblePackageIds() ?? [];
  if (opened?.resolver !== resolver || !resolver) {
    opened = resolver && { resolver, index: new OfflineNameIndex(resolver) };
    await deleteOrphanedNames(packageIds);
  }
  return packageIds.length ? opened?.index : undefined;
}

/** Reads the names of a new area while the device is still online, so its first offline search is ready. */
export async function prepareOfflineNames(): Promise<void> {
  await (await openOfflineNames())?.prepare(null);
}
