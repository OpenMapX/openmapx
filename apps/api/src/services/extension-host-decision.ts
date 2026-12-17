import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { findRepoRoot, services } from "@openmapx/core/server";
import { verifyExtensionChildren } from "@openmapx/core/services/extension-children";
import {
  extensionManifestRequirement,
  incompatibleRequirements,
} from "@openmapx/extension-contracts/platform";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db";
import {
  extensionNameClaim,
  installedExtension,
  installedExtensionComponent,
  installedIntegration,
  serviceRepository,
} from "../db/schema";
import { DEPLOYED_INTEGRATION_RECORDS_DIR } from "./agent-integrations";
import { ExtensionPreflightError } from "./extension-errors";
import { claimsOf, extensionNameClaims } from "./extension-name-claims";
import { assertNotRevoked } from "./extension-preview";

const same = (a: unknown, b: unknown) =>
  services.fingerprintJson(a) === services.fingerprintJson(b);

export function refuseDecision(): never {
  throw new ExtensionPreflightError("Extension records do not match the host decision");
}

export function hostDecision(id: string, transactionId?: string) {
  const infra = join(findRepoRoot(), "infra", "docker");
  const record = services.readExtensionRecord(infra, id);
  if (
    !record ||
    record.pending?.phase === "prepared" ||
    (transactionId && record.next.transactionId !== transactionId)
  )
    return refuseDecision();
  return record;
}

/** Re-read the pinned child on disk. A prepared child can still describe
 * either checkout, so only published or settled bytes are admissible. */
export function verifiedChildren(next: services.ExtensionDecision) {
  const infra = join(findRepoRoot(), "infra", "docker");
  const { community, customIntegrations } = services.agentStatePaths(infra);
  const custom =
    process.env.OPENMAPX_CUSTOM_INTEGRATIONS_DIR?.trim() ||
    (process.env.NODE_ENV === "production" ? "/app/custom_integrations" : customIntegrations);
  const records = services.readIntegrationRecordsAt(
    process.env.NODE_ENV === "production"
      ? DEPLOYED_INTEGRATION_RECORDS_DIR
      : services.integrationRecordsDirectory(infra),
  );
  const children = verifyExtensionChildren(next, community, custom, records, refuseDecision);
  return { ...children, claims: extensionNameClaims(next, children.manifests) };
}

export async function projectionMatches(
  tx: Pick<typeof db, "select">,
  next: services.ExtensionDecision,
  children: ReturnType<typeof verifiedChildren>,
) {
  const id = next.manifest.id;
  const [row] = await tx.select().from(installedExtension).where(eq(installedExtension.id, id));
  if (
    row?.installationKind !== "catalog" ||
    row.lastOperationId !== next.transactionId ||
    row.enabled !== (next.state === "enabled") ||
    row.name !== next.manifest.name ||
    row.installedVersion !== next.manifest.version ||
    row.sourceTrust !== next.sourceTrust ||
    row.sourceUrl !== (next.sourceUrl ?? null) ||
    !same(row.manifest, next.manifest) ||
    !same(row.approvedGrants, next.approvedGrants)
  )
    return false;
  const claims = await claimsOf(id, tx);
  if (!children.claims.every((c) => claims.some((row) => same(c, row)))) return false;
  const links = await tx
    .select()
    .from(installedExtensionComponent)
    .where(eq(installedExtensionComponent.extensionId, id));
  const components = services.extensionComponentSummary(next.manifest);
  if (
    links.length !== components.length ||
    !components.every((c) =>
      links.some(
        (link) =>
          link.kind === c.kind &&
          link.componentId === c.id &&
          link.resolvedCommit === (children.services.get(c.id)?.commit ?? null) &&
          link.imageDigest === (children.services.get(c.id)?.manifest.container.digest ?? null),
      ),
    )
  )
    return false;
  const integrations = await tx
    .select()
    .from(installedIntegration)
    .where(inArray(installedIntegration.id, Object.keys(next.integrations)));
  const repos = await tx
    .select()
    .from(serviceRepository)
    .where(inArray(serviceRepository.hash, Object.keys(next.repositories)));
  return (
    children.pendingIntegrationRows.every((i) =>
      integrations.some(
        (r) =>
          r.id === i.id &&
          r.sourceType === "registry" &&
          r.lastTransactionId === i.transactionId &&
          r.installedVersion === next.manifest.version &&
          r.repository === i.repository,
      ),
    ) &&
    children.pendingServiceRepoRows.every((s) =>
      repos.some(
        (r) =>
          r.hash === s.hash &&
          r.lastSha === s.lastSha &&
          r.url === s.url &&
          r.pinnedRef === s.pinnedRef &&
          r.lastTransactionId === s.lastTransactionId,
      ),
    )
  );
}

/** D09 denies new activations. An already running version keeps its advisory. */
export async function checkPendingActivation({ next, pending }: services.ExtensionRecord) {
  const action = pending?.action;
  if (action === "install" || action === "update" || action === "enable")
    await assertNotRevoked(next.manifest.id, next.manifest.version, action === "enable");
}

/** Existing catalogs and retained names cannot be converted into a trusted host decision. */
export async function missingHostExtensionParents(mode: "boot" | "admission" = "admission") {
  const infra = join(findRepoRoot(), "infra", "docker");
  const { community } = services.agentStatePaths(infra);
  const owners = new Set<string>();
  const check = (
    child?: {
      extensionId: string | null;
      pending?: { next: { extensionId: string | null } } | null;
    } | null,
  ) => {
    const id = child?.pending?.next.extensionId ?? child?.extensionId;
    if (id) owners.add(id);
  };
  const directory = lstatSync(community, { throwIfNoEntry: false });
  if (directory && !directory.isDirectory()) throw Error("Community service records unavailable");
  if (directory)
    for (const file of readdirSync(community)) {
      const hash = services.communityRecordRepository(file);
      if (hash) check(services.readCommunityRepositoryRecord(community, hash));
    }
  // An image can boot without the host mounts. Still check SQL ownership,
  // and require the complete inventory before admitting a host change.
  const deployed = process.env.NODE_ENV === "production";
  if (
    !deployed ||
    mode === "admission" ||
    lstatSync(DEPLOYED_INTEGRATION_RECORDS_DIR, { throwIfNoEntry: false })
  ) {
    const integrations = deployed
      ? services.readIntegrationRecordsAt(DEPLOYED_INTEGRATION_RECORDS_DIR)
      : services.readIntegrationRecords(infra);
    for (const entry of integrations.records.values()) check(entry);
  }
  for (const row of await db.select({ id: installedExtension.id }).from(installedExtension))
    owners.add(row.id);
  for (const row of await db
    .selectDistinct({ id: extensionNameClaim.extensionId })
    .from(extensionNameClaim))
    owners.add(row.id);
  return [...owners].filter((id) => !services.readExtensionRecord(infra, id));
}

/** A missing decision holds only its owner. The API and safe mode must remain available. */
export async function reportMissingExtensionParents() {
  const { listAttentionKeys, raiseAttention, resolveAttention } = await import("./attention");
  const prefix = "extension-reinstall:";
  const missing = new Set(await missingHostExtensionParents("boot"));
  for (const key of await listAttentionKeys(prefix)) {
    if (!missing.has(key.slice(prefix.length))) await resolveAttention(key);
  }
  for (const id of missing) {
    await raiseAttention({
      key: prefix + id,
      source: "extensions",
      severity: "critical",
      title: `Extension "${id}" has no host record`,
      detail: "Rebuild the instance and reinstall the extension with openmapx ext install.",
    });
  }
}

/** Read the decision on every discovery, even when no SQL row exists. */
export async function canLoadHostExtension(id: string, integrationId: string) {
  try {
    const record = hostDecision(id);
    const { next } = record;
    if (next.state !== "enabled" || !Object.hasOwn(next.integrations, integrationId)) return false;
    if (incompatibleRequirements([extensionManifestRequirement(id, next.manifest)]).length)
      return false;
    const checked = verifiedChildren(next);
    await checkPendingActivation(record);
    return (
      (await projectionMatches(db, next, checked)) &&
      same(hostDecision(id, next.transactionId), record)
    );
  } catch {
    return false;
  }
}
