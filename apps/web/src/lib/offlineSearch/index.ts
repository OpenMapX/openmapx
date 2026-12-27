import { createOfflinePackageStorage } from "../offlineAreas/packageStorage";
import { ensureOfflinePackageRuntime, refreshOfflinePackageRuntime } from "../offlineAreas/runtime";
import { deleteOrphanedNames, OfflineNameIndex } from "./nameIndex";

export {
  findCategoryPlaces,
  isOfflineCategory,
  OFFLINE_CATEGORIES,
  stopLabelKey,
} from "./categoryPlaces";
export { deleteStoredNames, type OfflineNameIndex, type PrepareProgress } from "./nameIndex";
export { type FoundNames, searchNames } from "./searchNames";

type Resolver = NonNullable<Awaited<ReturnType<typeof ensureOfflinePackageRuntime>>>;

let opened: { resolver: Resolver; index: OfflineNameIndex } | undefined;

const isStored = async (packageId: string) =>
  (await createOfflinePackageStorage().get(packageId))?.status === "ready";

/** The names in this device's downloaded areas, or undefined when it has none. */
export async function openOfflineNames(): Promise<OfflineNameIndex | undefined> {
  const resolver = await ensureOfflinePackageRuntime();
  if (resolver && opened?.resolver === resolver)
    return (await opened.index.packageIds()).length ? opened.index : undefined;
  opened = resolver && { resolver, index: new OfflineNameIndex(resolver, isStored) };
  const packageIds = (await opened?.index.packageIds()) ?? [];
  await deleteOrphanedNames(packageIds);
  return packageIds.length ? opened?.index : undefined;
}

/** The same after another look at the device, for a person who can come from another window. */
export async function reopenOfflineNames(): Promise<OfflineNameIndex | undefined> {
  await refreshOfflinePackageRuntime();
  return openOfflineNames();
}

/** Reads the names of a new area while the device is still online, so its first offline search is ready. */
export async function prepareOfflineNames(): Promise<void> {
  await (await openOfflineNames())?.prepare(null);
}
