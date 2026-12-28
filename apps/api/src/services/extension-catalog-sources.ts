/**
 * Where the extension store reads catalogues from: the default catalogue, as
 * the operator's `extensions.catalogSource` setting chooses it, and the sources
 * the operator added, which are kept in the database.
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "@openmapx/core/ops";
import { envString } from "@openmapx/core/server-env";
import { asc, eq } from "drizzle-orm";
import { db } from "../db";
import { extensionCatalogSource } from "../db/schema";
import { readExtensionPolicy } from "./extension-policy";
import type { ExtensionCatalogSource } from "./extension-store";

/**
 * The catalogue commit the pinned snapshot of this release reads: the address
 * the store falls back to when the catalogue's default branch cannot be used,
 * and the only one it reads when the operator pins the catalogue.
 */
export const PINNED_CATALOG_COMMIT = "95d5ad4d4215cc84332cc47d72533ad13c1bd12f";
/**
 * The catalogue repository's default branch. What it lists is not pinned by
 * this release: an entry read from it is verified only by its own hash pin of
 * the manifest, as from any other address of the default catalogue.
 */
export const LATEST_CATALOG_URL =
  "https://raw.githubusercontent.com/openmapx/community-extensions/main/catalog.json";
export const PINNED_CATALOG_URL = `https://raw.githubusercontent.com/openmapx/community-extensions/${PINNED_CATALOG_COMMIT}/catalog.json`;

export type CatalogSourceMode = "latest" | "pinned" | "override";
export interface DefaultCatalogSource {
  mode: CatalogSourceMode;
  url: string;
  /** Read when `url` cannot be read or serves a document this host refuses. */
  fallbackUrl: string | null;
}

/**
 * `EXTENSION_CATALOG_URL`, for mirrors and tests, replaces both addresses and
 * the setting. Otherwise "latest" reads the default branch with the recorded
 * commit as fallback, and "pinned" reads the recorded commit only.
 */
export async function defaultCatalogSource(): Promise<DefaultCatalogSource> {
  const override = envString("EXTENSION_CATALOG_URL", "");
  if (override) return { mode: "override", url: override, fallbackUrl: null };
  const { catalogSource } = await readExtensionPolicy();
  return catalogSource === "pinned"
    ? { mode: "pinned", url: PINNED_CATALOG_URL, fallbackUrl: null }
    : { mode: "latest", url: LATEST_CATALOG_URL, fallbackUrl: PINNED_CATALOG_URL };
}

/** The operator's sources, oldest first: for an id listed twice, the older source's entry is shown. */
export async function listOperatorSources(): Promise<ExtensionCatalogSource[]> {
  const rows = await db
    .select({ url: extensionCatalogSource.url, label: extensionCatalogSource.label })
    .from(extensionCatalogSource)
    .orderBy(asc(extensionCatalogSource.createdAt), asc(extensionCatalogSource.url));
  return rows.map((row) => ({ url: row.url, label: row.label, isDefault: false }));
}

/**
 * Adds a source the caller has checked; adding one that is listed already
 * changes nothing, its label included. The route writes the audit row that
 * names the administrator.
 */
export async function addOperatorSource(url: string, label: string): Promise<void> {
  await db.insert(extensionCatalogSource).values({ url, label }).onConflictDoNothing();
}

/** Removing a source that is not listed changes nothing. */
export async function removeOperatorSource(url: string): Promise<void> {
  await db.delete(extensionCatalogSource).where(eq(extensionCatalogSource.url, url));
}

/** Raise it when a catalogue cached by an earlier release must not be used. */
const CACHE_FORMAT = 2;

/**
 * Names the sources a catalogue was built from, so a cached catalogue is used
 * only for the same sources: the mode, both default addresses and the
 * operator's addresses in order. Labels are display text and not part of it.
 * A catalogue cached in another format counts as one of other sources.
 */
export function sourcesKey(
  defaultSource: DefaultCatalogSource,
  operator: readonly ExtensionCatalogSource[],
): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        format: CACHE_FORMAT,
        mode: defaultSource.mode,
        url: defaultSource.url,
        fallbackUrl: defaultSource.fallbackUrl,
        operator: operator.map((source) => source.url),
      }),
    )
    .digest("hex");
}
