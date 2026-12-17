import { lstatSync } from "node:fs";
import { join } from "node:path";
import {
  type IntegrationProtocols,
  integrationIncompatibility,
} from "@openmapx/extension-contracts/platform";
import { assertAllowedGitUrl } from "../git-url";
import {
  communityInventory,
  RecordedRepositoryIncompatible,
  readCommunityRepositoryRecord,
  verifyRecordedRepository,
} from "./community-repository-records";
import type { ExtensionDecision } from "./extension-records";
import { fingerprintJson } from "./extension-review";
import { canonicalExtensionLocator } from "./extension-schema";
import { verifyIntegrationFiles } from "./extension-state-archive";
import {
  readIntegrationManifest,
  type readIntegrationRecordsAt,
  sha256Hex,
} from "./integration-records";
import type { ServiceManifest } from "./types";

const same = (a: unknown, b: unknown) => fingerprintJson(a) === fingerprintJson(b);
const digest = (list: unknown) => sha256Hex(Buffer.from(fingerprintJson(list)));

/** Pinned ownership and bytes must agree in the host store and the API mounts. */
export function verifyExtensionChildren(
  next: ExtensionDecision,
  community: string,
  custom: string,
  records: ReturnType<typeof readIntegrationRecordsAt>,
  refuseDecision: () => never,
  allowEmpty = false,
) {
  const { manifest, state } = next;
  if (
    !(lstatSync(community, { throwIfNoEntry: false })?.isDirectory() ?? allowEmpty) ||
    !(lstatSync(custom, { throwIfNoEntry: false })?.isDirectory() ?? allowEmpty) ||
    records.unreadable.length
  )
    refuseDecision();
  const inventory = communityInventory(community, []);
  const absent = state === "retained";
  const checked = new Map<
    string,
    { manifest: { container: { digest: string } }; commit: string }
  >();
  const manifests = new Map<string, ServiceManifest>();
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
    const hash = sha256Hex(Buffer.from(url)).slice(0, 16);
    const pin = next.repositories[hash];
    const child = readCommunityRepositoryRecord(community, hash);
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
      const verified = verifyRecordedRepository(directory, { ...child, pending: null });
      inventory = verified.map(({ service: { manifest } }) => {
        manifests.set(manifest.id, manifest);
        return { id: manifest.id, digest: manifest.container.digest };
      });
    } catch (error) {
      if (state !== "disabled" || !(error instanceof RecordedRepositoryIncompatible)) throw error;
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
      child.source.url !== canonicalExtensionLocator(artifact) ||
      child.source.sha256 !== sha256 ||
      (child.pending &&
        (child.pending.phase !== "published" ||
          child.pending.transactionId !== pin.transactionId)) ||
      digest(child.files) !== pin.digest
    )
      refuseDecision();
    const bytes = readIntegrationManifest(directory);
    if (
      sha256Hex(bytes) !== child.files.find((file) => file.path === "manifest.json")?.sha256 ||
      !verifyIntegrationFiles(directory, child.files)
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
      (r) =>
        (r.extensionId === manifest.id ||
          readCommunityRepositoryRecord(community, r.repository)?.pending?.next.extensionId ===
            manifest.id) &&
        (absent || !next.repositories[r.repository]),
    ) ||
    [...records.records.values()].some(
      (r) =>
        (r.extensionId === manifest.id || r.pending?.next.extensionId === manifest.id) &&
        (absent || !next.integrations[r.integrationId]),
    )
  )
    refuseDecision();
  return {
    services: checked,
    manifests,

    schemas,
    pendingServiceRepoRows,
    pendingIntegrationRows,
  };
}
