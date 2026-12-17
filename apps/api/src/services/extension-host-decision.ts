import { lstatSync } from "node:fs";
import { join } from "node:path";
import { assertAllowedGitUrl, findRepoRoot, services } from "@openmapx/core/server";
import {
  extensionManifestRequirement,
  type IntegrationProtocols,
  incompatibleRequirements,
  integrationIncompatibility,
} from "@openmapx/extension-contracts/platform";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db";
import {
  installedExtension,
  installedExtensionComponent,
  installedIntegration,
  serviceRepository,
} from "../db/schema";
import { DEPLOYED_INTEGRATION_RECORDS_DIR } from "./agent-integrations";
import { hashUrl } from "./community-repositories";
import { ExtensionPreflightError } from "./extension-errors";
import { claimsOf, extensionNameClaims } from "./extension-name-claims";
import { assertNotRevoked } from "./extension-preview";

const same = (a: unknown, b: unknown) =>
  services.fingerprintJson(a) === services.fingerprintJson(b);
const digest = (list: unknown) => services.sha256Hex(Buffer.from(services.fingerprintJson(list)));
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
  const { manifest, state } = next;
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
  if (
    !lstatSync(community).isDirectory() ||
    !lstatSync(custom).isDirectory() ||
    records.unreadable.length
  )
    refuseDecision();
  const inventory = services.communityInventory(community, []);
  const absent = state === "retained";
  const checked = new Map<
    string,
    { manifest: { container: { digest: string } }; commit: string }
  >();
  const manifests = new Map<string, services.ServiceManifest>();
  const schemas = new Map<string, { configSchema?: Record<string, unknown> }>();
  const pendingServiceRepoRows = [];
  const pendingIntegrationRows = [];
  const repos = new Map((manifest.services ?? []).map((s) => [s.repo, s.ref]));
  if (
    repos.size !== Object.keys(next.repositories).length ||
    (manifest.integrations ?? []).length !== Object.keys(next.integrations).length
  )
    refuseDecision();
  for (const [repo, ref] of repos) {
    const url = assertAllowedGitUrl(repo).canonical;
    const hash = hashUrl(url);
    const pin = next.repositories[hash];
    const child = services.readCommunityRepositoryRecord(community, hash);
    const directory = join(community, hash);
    if (!pin) refuseDecision();
    if (absent) {
      if (child || lstatSync(directory, { throwIfNoEntry: false })) refuseDecision();
      continue;
    }
    if (
      !child ||
      child.extensionId !== manifest.id ||
      child.url !== url ||
      child.commit !== pin.commit ||
      (ref && /^[a-f0-9]{40}$/.test(ref) && ref !== child.commit) ||
      digest(child.manifests) !== pin.digest ||
      (child.pending &&
        (child.pending.phase !== "published" || child.pending.transactionId !== pin.transactionId))
    )
      refuseDecision();
    const expected = (manifest.services ?? []).filter((s) => s.repo === repo);
    let inventory: { id: string; digest: unknown }[];
    try {
      const verified = services.verifyRecordedRepository(directory, { ...child, pending: null });
      inventory = verified.map(({ service: { manifest } }) => {
        manifests.set(manifest.id, manifest);
        return { id: manifest.id, digest: manifest.container.digest };
      });
    } catch (error) {
      if (state !== "disabled" || !(error instanceof services.RecordedRepositoryIncompatible))
        throw error;
      inventory = error.inventory;
    }
    if (inventory.length !== expected.length) refuseDecision();
    for (const { id, digest } of inventory) {
      if (
        !expected.some((s) => s.service === id) ||
        checked.has(id) ||
        typeof digest !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(digest) ||
        !same(child.approvedGrants[id] ?? [], next.approvedGrants[id] ?? [])
      )
        refuseDecision();
      checked.set(id, { manifest: { container: { digest } }, commit: pin.commit });
    }
    pendingServiceRepoRows.push({
      hash,
      url,
      lastSha: pin.commit,
      pinnedRef: ref ?? null,
      lastTransactionId: pin.transactionId,
    });
  }
  for (const { id, artifact, sha256 } of manifest.integrations ?? []) {
    const pin = next.integrations[id];
    const child = records.records.get(id);
    const directory = join(custom, id);
    if (!pin) refuseDecision();
    if (absent) {
      if (child || lstatSync(directory, { throwIfNoEntry: false })) refuseDecision();
      continue;
    }
    if (
      !child ||
      child.extensionId !== manifest.id ||
      child.status !== "ok" ||
      child.source?.kind !== "artifact" ||
      child.source.url !== services.canonicalExtensionLocator(artifact) ||
      child.source.sha256 !== sha256 ||
      (child.pending &&
        (child.pending.phase !== "published" ||
          child.pending.transactionId !== pin.transactionId)) ||
      digest(child.files) !== pin.digest
    )
      refuseDecision();
    const bytes = services.readIntegrationManifest(directory);
    if (
      services.sha256Hex(bytes) !==
        child.files.find((file) => file.path === "manifest.json")?.sha256 ||
      !services.verifyIntegrationFiles(directory, child.files)
    )
      refuseDecision();
    const data = JSON.parse(bytes.toString("utf8")) as IntegrationProtocols & {
      configSchema?: Record<string, unknown>;
    };
    if (data.id !== id || (state === "enabled" && integrationIncompatibility(data)))
      refuseDecision();
    schemas.set(id, data);
    pendingIntegrationRows.push({
      id,
      repository: next.sourceUrl ?? artifact,
      transactionId: pin.transactionId,
    });
  }
  if (
    inventory.repositories.some(
      (r) => r.extensionId === manifest.id && (absent || !next.repositories[r.repository]),
    ) ||
    [...records.records.values()].some(
      (r) => r.extensionId === manifest.id && (absent || !next.integrations[r.integrationId]),
    )
  )
    refuseDecision();
  return {
    services: checked,
    manifests,
    claims: extensionNameClaims(next, manifests),
    schemas,
    pendingServiceRepoRows,
    pendingIntegrationRows,
  };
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

/** The cutover will call this on every discovery, even when no SQL row exists. */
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
