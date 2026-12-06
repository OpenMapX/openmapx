/**
 * Stored extension settings as the installed manifest defines them. A row is
 * written under the manifest of its time; an update can drop the entry, change
 * its targets or change whether it is secret. Every reader that projects or
 * locks a key reads rows through here, so a row the installed manifest no
 * longer declares reaches nothing, and a row in the wrong stored form for its
 * entry reaches nothing until a value is entered again. This module opens no
 * value, so the vault's reader can use it.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { services as coreServices } from "@openmapx/core/server";
import { inArray } from "drizzle-orm";
import { db } from "../db";
import { type ExtensionSettingRow, extensionSetting, installedExtension } from "../db/schema";

type ExtensionManifest = coreServices.ExtensionManifest;
type Reader = Pick<typeof db, "select">;

/**
 * Rows of installed extensions limited to what their manifests declare, with
 * the manifest's targets. Rows of an extension that is not installed (an
 * uninstall that kept its data) are returned as stored: no registered
 * component reads them, and they keep their names claimed.
 */
export function reconcileExtensionSettingRows<
  Row extends Pick<ExtensionSettingRow, "extensionId" | "key" | "ciphertext" | "targets">,
>(rows: readonly Row[], manifests: ReadonlyMap<string, ExtensionManifest>): Row[] {
  return rows.flatMap((row) => {
    const manifest = manifests.get(row.extensionId);
    if (!manifest) return [row];
    const entry = (manifest.config ?? []).find((candidate) => candidate.key === row.key);
    if (!entry) return [];
    if ((row.ciphertext !== null) !== (entry.secret === true)) return [];
    return [{ ...row, targets: entry.targets }];
  });
}

/** The version an install job installs, as its own reads see it before its commit point. */
export interface ExtensionBeingInstalled {
  manifest: ExtensionManifest;
  /**
   * The rows the job writes at its commit point, standing in for the stored
   * ones of the same key: values for keys that already have a row, the
   * installed version's or one a kept-data uninstall left, and an update's
   * values for entries the installed version declares. They stay unwritten
   * until then so a rollback leaves those rows as they were.
   */
  pendingRows: ExtensionSettingRow[];
  /** Keys the job clears at its commit point, hidden from its own reads until then. */
  clearedKeys?: ReadonlySet<string>;
}

/**
 * The storage holds a holder rather than the install itself: timers and jobs
 * started inside `work` inherit the storage, and must read the stored
 * manifests once `work` has ended.
 */
const extensionBeingInstalled = new AsyncLocalStorage<{
  install: ExtensionBeingInstalled;
  active: boolean;
}>();

function activeInstall(): ExtensionBeingInstalled | undefined {
  const holder = extensionBeingInstalled.getStore();
  return holder?.active ? holder.install : undefined;
}

/**
 * Runs `work` with `install` standing in for the installed manifest of its
 * extension and for its pending rows, for the reads of `work` alone and only
 * until it settles: an install job renders and starts the version it installs
 * before its bookkeeping records that version, and an update's new entries
 * and values must reach the new containers. The job may fill `pendingRows`
 * while `work` runs.
 */
export async function withExtensionBeingInstalled<T>(
  install: ExtensionBeingInstalled,
  work: () => Promise<T>,
): Promise<T> {
  const holder = { install, active: true };
  try {
    return await extensionBeingInstalled.run(holder, work);
  } finally {
    holder.active = false;
  }
}

/** The parsed manifests of the installed extensions among `ids` (all when omitted). */
export async function installedExtensionManifests(
  database: Reader = db,
  ids?: readonly string[],
): Promise<Map<string, ExtensionManifest>> {
  if (ids?.length === 0) return new Map();
  const rows = await database
    .select({ id: installedExtension.id, manifest: installedExtension.manifest })
    .from(installedExtension)
    .where(ids ? inArray(installedExtension.id, [...ids]) : undefined);
  const manifests = new Map<string, ExtensionManifest>();
  for (const row of rows) {
    const parsed = coreServices.extensionManifestSchema.safeParse(row.manifest);
    if (parsed.success && parsed.data.id === row.id) manifests.set(row.id, parsed.data);
  }
  const pending = activeInstall()?.manifest;
  if (pending && (!ids || ids.includes(pending.id))) manifests.set(pending.id, pending);
  return manifests;
}

/**
 * Reconciles rows already read with the installed manifests of their
 * extensions. Inside an install job, its pending rows replace the stored rows
 * of the same keys and are added where none is stored.
 */
export async function currentExtensionSettingRows(
  rows: readonly ExtensionSettingRow[],
  database: Reader = db,
): Promise<ExtensionSettingRow[]> {
  const install = activeInstall();
  const pendingRows = install?.pendingRows ?? [];
  const clearedKeys = install?.clearedKeys;
  const held = new Set([...pendingRows.map((row) => row.key), ...(clearedKeys ?? [])]);
  const current =
    install && held.size > 0
      ? [
          ...rows.filter((row) => row.extensionId !== install.manifest.id || !held.has(row.key)),
          ...pendingRows,
        ]
      : rows;
  if (current.length === 0) return [];
  const manifests = await installedExtensionManifests(database, [
    ...new Set(current.map((row) => row.extensionId)),
  ]);
  return reconcileExtensionSettingRows(current, manifests);
}

/** Every stored setting, reconciled with the installed manifests. */
export async function readCurrentExtensionSettingRows(
  database: Reader = db,
): Promise<ExtensionSettingRow[]> {
  return currentExtensionSettingRows(await database.select().from(extensionSetting), database);
}
