/**
 * Which extension a name belongs to. An extension claims its service and
 * integration ids and the database roles and schemas its services request;
 * the claim outlives a kept-data uninstall, so a later extension cannot take
 * over what the first one left behind. A claim is bound to its source too: a
 * verified extension to the catalogue, a community one to the repository (or
 * publisher) it came from, so a manifest of the same id from elsewhere is
 * refused as well.
 */
import { assertAllowedGitUrl, type services as coreServices } from "@openmapx/core/server";
import { reservedIdError } from "@openmapx/extension-contracts/identifiers";
import { planDatabaseRoles } from "@openmapx/extension-contracts/service";
import { and, asc, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { db } from "../db";
import type { EXTENSION_NAME_CLAIM_KINDS } from "../db/extension-lifecycle-schema";
import {
  capabilityBinding,
  extensionNameClaim,
  extensionSetting,
  integrationConfig,
  integrationSecret,
  serviceConfig,
  serviceSecret,
} from "../db/schema";
import { ExtensionPreflightError } from "./extension-errors";

type ExtensionManifest = coreServices.ExtensionManifest;
type ServiceManifest = coreServices.ServiceManifest;
type ExtensionComponentRef = coreServices.ExtensionComponentRef;
type ExtensionTrust = "built-in" | "verified" | "community";
/** A Drizzle transaction, or a Drizzle database over a postgres.js transaction. */
type Transaction = Pick<typeof db, "select" | "insert" | "update" | "delete">;

export type ClaimKind = (typeof EXTENSION_NAME_CLAIM_KINDS)[number];
export interface NameClaim {
  kind: ClaimKind;
  name: string;
  source: string;
}

const CLAIM_LABELS: Record<ClaimKind, string> = {
  extension: "Extension id",
  service: "Service id",
  integration: "Integration id",
  "database-role": "Database role",
  "database-schema": "Database schema",
};

const VERIFIED_SOURCE = "verified";

export function assertExtensionIdRoutable(extensionId: string): void {
  const error = reservedIdError(extensionId);
  if (error) throw new ExtensionPreflightError(error, "EXTENSION_ID_RESERVED");
}

function assertClaimIds(extensionId: string, claims: readonly NameClaim[]): void {
  assertExtensionIdRoutable(extensionId);
  for (const claim of claims)
    if (claim.kind === "service" || claim.kind === "integration")
      assertExtensionIdRoutable(claim.name);
}

/**
 * Who publishes a community extension's integrations: the host and first two
 * path segments of its manifest's address (an owner and a repository on the
 * hosts extensions are published from), or `local` without an address. A
 * verified extension's publisher is the catalogue. Inline community entries
 * are bound to the entire catalogue URL, even within a shared directory.
 */
export function publisherKey(
  sourceTrust: ExtensionTrust,
  sourceUrl: string | undefined,
  inlineCatalog = false,
): string {
  if (sourceTrust !== "community") return VERIFIED_SOURCE;
  if (inlineCatalog && !sourceUrl)
    throw new ExtensionPreflightError("The inline catalog source is missing");
  if (!sourceUrl) return "local";
  if (inlineCatalog) return `catalog:${new URL(sourceUrl).href}`;
  const url = new URL(sourceUrl);
  const segments = url.pathname.split("/").filter((segment) => segment !== "");
  return [`${url.protocol}//${url.host}`, ...segments.slice(0, 2)].join("/");
}

function claimOrder(left: NameClaim, right: NameClaim): number {
  if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

/** The claims an extension makes: its components, and the roles and schemas its services request. Sorted by kind, then name. */
export function extensionNameClaims(
  opts: {
    manifest: ExtensionManifest;
    sourceUrl?: string;
    inlineCatalog?: boolean;
    sourceTrust: ExtensionTrust;
  },
  services: ReadonlyMap<string, ServiceManifest>,
): NameClaim[] {
  const community = opts.sourceTrust === "community";
  const publisher = publisherKey(opts.sourceTrust, opts.sourceUrl, opts.inlineCatalog);
  const repositoryOf = new Map(
    (opts.manifest.services ?? []).map((component) => [
      component.service,
      community
        ? `${opts.inlineCatalog ? `${publisher} ` : ""}${assertAllowedGitUrl(component.repo).canonical}`
        : VERIFIED_SOURCE,
    ]),
  );
  const claims: NameClaim[] = [
    {
      kind: "extension",
      name: opts.manifest.id,
      source: JSON.stringify([opts.sourceTrust, publisher]),
    },
  ];
  for (const [serviceId, source] of repositoryOf)
    claims.push({ kind: "service", name: serviceId, source });
  for (const integration of opts.manifest.integrations ?? [])
    claims.push({ kind: "integration", name: integration.id, source: publisher });

  const requesting = [...repositoryOf.keys()]
    .map((serviceId) => services.get(serviceId))
    .filter((manifest): manifest is ServiceManifest => manifest !== undefined);
  const schemas = new Map<string, string>();
  for (const role of planDatabaseRoles(requesting).roles) {
    // A role two services request is bound to the first of them by id.
    const source = repositoryOf.get([...role.serviceIds].sort()[0] ?? "") ?? VERIFIED_SOURCE;
    claims.push({ kind: "database-role", name: role.name, source });
    for (const schema of role.createSchemas) if (!schemas.has(schema)) schemas.set(schema, source);
  }
  for (const [schema, source] of schemas)
    claims.push({ kind: "database-schema", name: schema, source });
  return claims.sort(claimOrder);
}

async function claimRows(
  claims: readonly NameClaim[],
  tx: Pick<typeof db, "select"> = db,
): Promise<Array<{ kind: ClaimKind; name: string; extensionId: string; source: string }>> {
  if (claims.length === 0) return [];
  return tx
    .select({
      kind: extensionNameClaim.kind,
      name: extensionNameClaim.name,
      extensionId: extensionNameClaim.extensionId,
      source: extensionNameClaim.source,
    })
    .from(extensionNameClaim)
    .where(
      or(
        ...claims.map((claim) =>
          and(eq(extensionNameClaim.kind, claim.kind), eq(extensionNameClaim.name, claim.name)),
        ),
      ),
    );
}

function claimRefusals(
  extensionId: string,
  claims: readonly NameClaim[],
  rows: Awaited<ReturnType<typeof claimRows>>,
): string[] {
  const refusals: string[] = [];
  for (const claim of claims) {
    const row = rows.find((entry) => entry.kind === claim.kind && entry.name === claim.name);
    if (!row) continue;
    const label = `${CLAIM_LABELS[claim.kind]} "${claim.name}"`;
    if (row.extensionId !== extensionId)
      refusals.push(`${label} belongs to extension "${row.extensionId}"`);
    else if (claim.kind === "extension" && row.source !== claim.source)
      refusals.push(
        `${label} has data from a different or unknown publisher. Install from the same source or purge the kept data first.`,
      );
    else if (row.source !== claim.source)
      refusals.push(
        `${label} was installed by extension "${row.extensionId}" from ${row.source}; this manifest comes from ${claim.source}`,
      );
  }
  return refusals;
}

/** Throws ExtensionPreflightError naming the owner when a name is claimed by another extension or source. */
export async function assertNamesClaimable(
  extensionId: string,
  claims: readonly NameClaim[],
): Promise<void> {
  assertClaimIds(extensionId, claims);
  const refusals = claimRefusals(extensionId, claims, await claimRows(claims));
  if (refusals.length > 0)
    throw new ExtensionPreflightError(refusals.join("; "), "EXTENSION_NAME_OWNED");
}

/**
 * Inserts missing claims and returns the ones it inserted. A name another
 * extension or source claimed in the meantime fails the transaction with the
 * same message as `assertNamesClaimable`.
 */
export async function claimNames(
  tx: Transaction,
  extensionId: string,
  claims: readonly NameClaim[],
): Promise<NameClaim[]> {
  assertClaimIds(extensionId, claims);
  if (claims.length === 0) return [];
  const inserted = await tx
    .insert(extensionNameClaim)
    .values(claims.map((claim) => ({ ...claim, extensionId })))
    .onConflictDoNothing()
    .returning({
      kind: extensionNameClaim.kind,
      name: extensionNameClaim.name,
      source: extensionNameClaim.source,
    });
  const refusals = claimRefusals(extensionId, claims, await claimRows(claims, tx));
  if (refusals.length > 0)
    throw new ExtensionPreflightError(refusals.join("; "), "EXTENSION_NAME_OWNED");
  return inserted.sort(claimOrder);
}

/** Releases the extension's claims: the named ones, or all of them. */
export async function releaseNameClaims(
  tx: Transaction,
  extensionId: string,
  claims?: readonly NameClaim[],
): Promise<void> {
  const owned = eq(extensionNameClaim.extensionId, extensionId);
  if (!claims) {
    await tx.delete(extensionNameClaim).where(owned);
    return;
  }
  if (claims.length === 0) return;
  await tx
    .delete(extensionNameClaim)
    .where(
      and(
        owned,
        or(
          ...claims.map((claim) =>
            and(eq(extensionNameClaim.kind, claim.kind), eq(extensionNameClaim.name, claim.name)),
          ),
        ),
      ),
    );
}

export async function claimsOf(
  extensionId: string,
  tx: Pick<typeof db, "select"> = db,
): Promise<NameClaim[]> {
  return tx
    .select({
      kind: extensionNameClaim.kind,
      name: extensionNameClaim.name,
      source: extensionNameClaim.source,
    })
    .from(extensionNameClaim)
    .where(eq(extensionNameClaim.extensionId, extensionId))
    .orderBy(asc(extensionNameClaim.kind), asc(extensionNameClaim.name));
}

/**
 * The service names other extensions claim, installed or not: a claim stays
 * with data an uninstall kept, so its volumes may still exist.
 */
export async function serviceClaimsOfOtherExtensions(
  extensionId: string,
): Promise<Array<{ name: string; extensionId: string }>> {
  return db
    .select({ name: extensionNameClaim.name, extensionId: extensionNameClaim.extensionId })
    .from(extensionNameClaim)
    .where(
      and(eq(extensionNameClaim.kind, "service"), ne(extensionNameClaim.extensionId, extensionId)),
    )
    .orderBy(asc(extensionNameClaim.name));
}

/**
 * Distinct extension ids in extension_name_claim and extension_setting, sorted.
 * Without the installed ones, these are the extensions whose data was kept
 * (or that an install which never committed left behind).
 */
export async function claimedExtensionIds(): Promise<string[]> {
  const [claimed, configured] = await Promise.all([
    db.selectDistinct({ id: extensionNameClaim.extensionId }).from(extensionNameClaim),
    db.selectDistinct({ id: extensionSetting.extensionId }).from(extensionSetting),
  ]);
  return [...new Set([...claimed, ...configured].map((row) => row.id))].sort();
}

/** The five configuration tables, each with the column naming its component. */
function configurationTables() {
  return [
    { kind: "service" as const, table: serviceConfig, component: serviceConfig.serviceId },
    { kind: "service" as const, table: serviceSecret, component: serviceSecret.serviceId },
    {
      kind: "integration" as const,
      table: integrationConfig,
      component: integrationConfig.integrationId,
    },
    {
      kind: "integration" as const,
      table: integrationSecret,
      component: integrationSecret.integrationId,
    },
    {
      kind: "integration" as const,
      table: capabilityBinding,
      component: capabilityBinding.integrationId,
    },
  ];
}

function componentIds(
  components: readonly ExtensionComponentRef[],
  kind: "service" | "integration",
) {
  return [...new Set(components.filter((c) => c.kind === kind).map((c) => c.id))];
}

/**
 * Sets owner_extension_id on the rows of the five tables that belong to these
 * components. A row another extension owns keeps its owner;
 * `assertNoForeignConfigurationRows` refuses such a component first.
 */
export async function tagOwnedConfigurationRows(
  tx: Transaction,
  extensionId: string,
  components: readonly ExtensionComponentRef[],
): Promise<void> {
  for (const { kind, table, component } of configurationTables()) {
    const ids = componentIds(components, kind);
    if (ids.length === 0) continue;
    await tx
      .update(table)
      .set({ ownerExtensionId: extensionId })
      .where(
        and(
          inArray(component, ids),
          or(isNull(table.ownerExtensionId), eq(table.ownerExtensionId, extensionId)),
        ),
      );
  }
}

/** Refuses when rows of the five configuration tables for these components carry another owner. */
export async function assertNoForeignConfigurationRows(
  extensionId: string,
  components: readonly ExtensionComponentRef[],
): Promise<void> {
  for (const { kind, table, component } of configurationTables()) {
    const ids = componentIds(components, kind);
    if (ids.length === 0) continue;
    const [foreign] = await db
      .select({ id: component, owner: table.ownerExtensionId })
      .from(table)
      .where(
        and(
          inArray(component, ids),
          isNotNull(table.ownerExtensionId),
          ne(table.ownerExtensionId, extensionId),
        ),
      )
      .limit(1);
    if (foreign)
      throw new ExtensionPreflightError(
        `Stored settings of ${kind} "${foreign.id}" belong to extension "${foreign.owner}"`,
        "EXTENSION_NAME_OWNED",
      );
  }
}
