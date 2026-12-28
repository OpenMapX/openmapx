import { createOfflinePackageStorage } from "../offlineAreas/packageStorage";
import { ensureOfflinePackageRuntime } from "../offlineAreas/runtime";
import type { OfflinePackageEntry } from "../offlineAreas/types";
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

/** Forgets the names of areas that are gone. An area that cannot be read right now keeps them. */
async function deleteNamesOfRemovedAreas(): Promise<void> {
  let areas: OfflinePackageEntry[];
  try {
    areas = await createOfflinePackageStorage().list();
  } catch {
    return;
  }
  await deleteOrphanedNames(areas.map(({ id }) => id));
}

/** The names in this device's downloaded areas, or undefined when it has none. */
export async function openOfflineNames(): Promise<OfflineNameIndex | undefined> {
  const resolver = await ensureOfflinePackageRuntime();
  const changed = opened?.resolver !== resolver;
  if (changed) opened = resolver && { resolver, index: new OfflineNameIndex(resolver, isStored) };
  const index = opened?.index;
  if (changed) await deleteNamesOfRemovedAreas();
  return index && (await index.packageIds()).length ? index : undefined;
}

/** Reads the names of a new area while the device is still online, so its first offline search is ready. */
export async function prepareOfflineNames(): Promise<void> {
  await (await openOfflineNames())?.prepare(null);
}
