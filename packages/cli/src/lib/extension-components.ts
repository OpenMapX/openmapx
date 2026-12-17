import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { restoreExtensionRoleHelper } from "../commands/backup-restore-instance";
import { stackContainers } from "../release-helper/plan";
import { helperDocker } from "../release-helper/render";
import { communityRepositoryId } from "./community-repositories";
import { extensionStores, type reviewHostExtension } from "./extension-host";
import { createExtensionResources, rememberExtensionMounts } from "./extension-resources";
import { repoPaths } from "./paths";

type Review = Awaited<ReturnType<typeof reviewHostExtension>>;
type Decision = services.ExtensionDecision;
export type Intent = services.ExtensionRecord & {
  pending: NonNullable<services.ExtensionRecord["pending"]>;
};
export const transaction = () => `txn1_${randomBytes(12).toString("hex")}`;
const digest = (list: unknown) => services.sha256Hex(Buffer.from(services.fingerprintJson(list)));
const builtIns = new Set<string>(services.RELEASE_BUILT_IN_SERVICE_IDS);
const mismatch = () =>
  Error("The installed extension no longer matches the recorded owner or contents");

export function reviewedDecision(review: Review): Decision {
  const { manifest, sourceTrust, sourceUrl, catalogUrl } = review.resolved;
  return {
    manifest,
    sourceTrust,
    sourceUrl,
    catalogUrl,
    approvedGrants: Object.fromEntries(
      [...review.inspected].map(([id, { manifest: m }]) => [id, services.deriveGrants(m)]),
    ),
    settingsRef: null,
    state: "enabled",
    transactionId: transaction(),
    repositories: Object.fromEntries(
      review.inspections.repositories.map(({ url, commit }) => [
        communityRepositoryId(url),
        { transactionId: transaction(), commit, digest: "0".repeat(64) },
      ]),
    ),
    integrations: Object.fromEntries(
      review.inspections.integrations.map(({ id }) => [
        id,
        { transactionId: `itx1_${randomBytes(12).toString("hex")}`, digest: "0".repeat(64) },
      ]),
    ),
  };
}

function hostResources(infraDir: string) {
  return createExtensionResources({
    infraDir,
    execFile: async (file, args, { timeout, maxBuffer, signal }) => {
      const { stdout, stderr } = await execa(file, args, {
        cancelSignal: signal,
        timeout,
        maxBuffer,
      });
      return { stdout, stderr };
    },
    loadAuthority: () => services.captureReleaseServiceAuthority(repoPaths().root),
  });
}

export async function inspectHostVolumes(
  infraDir: string,
  extensionId: string,
  manifests: readonly services.ServiceManifest[],
  signal: AbortSignal,
) {
  const volumes = manifests.flatMap((manifest) => manifest.volumes?.map((v) => v.name) ?? []);
  const result = await hostResources(infraDir).inspectVolumes({ extensionId, volumes }, signal);
  if (result.foreign.length) throw Error("A volume belongs to a different extension");
  return result.labelled;
}

export function extensionComponents(infraDir: string, signal: AbortSignal) {
  const stores = extensionStores();
  const paths = services.agentStatePaths(infraDir);
  const roles = restoreExtensionRoleHelper();
  const resources = hostResources(infraDir);
  const repository = (hash: string) =>
    services.readCommunityRepositoryRecord(paths.community, hash);
  const integrations = () => {
    const inventory = services.readIntegrationRecords(infraDir);
    if (inventory.unreadable.length) throw mismatch();
    return inventory.records;
  };
  function verify(next: Decision) {
    const id = next.manifest.id;
    const absent = next.state === "retained";
    for (const [hash, pin] of Object.entries(next.repositories)) {
      const child = repository(hash);
      const dir = join(paths.community, hash);
      if (absent) {
        if (child || existsSync(dir)) throw mismatch();
        continue;
      }
      if (
        !child ||
        child.extensionId !== id ||
        !child.url ||
        communityRepositoryId(child.url) !== hash ||
        next.manifest.services?.some(
          (s) =>
            communityRepositoryId(s.repo) === hash &&
            (s.repo !== child.url ||
              digest(child.approvedGrants[s.service] ?? []) !==
                digest(next.approvedGrants[s.service] ?? [])),
        ) ||
        child.commit !== pin.commit ||
        digest(child.manifests) !== pin.digest ||
        (child.pending &&
          (child.pending.transactionId !== pin.transactionId ||
            child.pending.phase !== "published"))
      )
        throw mismatch();
      try {
        services.verifyRecordedRepository(dir, { ...child, pending: null });
      } catch (error) {
        if (
          next.state !== "disabled" ||
          !(error instanceof services.RecordedRepositoryIncompatible)
        )
          throw error;
      }
    }
    const installed = integrations();
    for (const [component, pin] of Object.entries(next.integrations)) {
      const child = installed.get(component);
      const dir = join(paths.customIntegrations, component);
      const entry = next.manifest.integrations?.find((i) => i.id === component);
      if (absent) {
        if (child || existsSync(dir)) throw mismatch();
        continue;
      }
      if (
        !child ||
        child.extensionId !== id ||
        !entry ||
        child.status !== "ok" ||
        child.source?.kind !== "artifact" ||
        child.source.url !== services.canonicalExtensionLocator(entry.artifact) ||
        child.source.sha256 !== entry.sha256 ||
        digest(child.files) !== pin.digest ||
        (child.pending &&
          (child.pending.transactionId !== pin.transactionId ||
            child.pending.phase !== "published")) ||
        !services.verifyIntegrationFiles(dir, child.files)
      )
        throw mismatch();
    }
  }
  async function publish(record: Intent) {
    const { id, next, pending } = record;
    for (const [hash, pin] of Object.entries(next.repositories)) {
      const entries =
        next.manifest.services?.filter((s) => communityRepositoryId(s.repo) === hash) ?? [];
      const first = entries[0];
      if (!first) throw mismatch();
      const serviceIds = entries.map((e) => e.service);
      const result = await stores.store.publish(
        {
          kind: "serviceRepository.publish",
          extensionId: id,
          url: first.repo,
          commit: pin.commit,
          ref: first.ref,
          serviceIds,
          recovery: {
            selectionBefore:
              pending.selectionBefore.source === "default" ? null : pending.selectionBefore.roots,
            touchedServiceIds: serviceIds,
            previouslyEnabledServiceIds: serviceIds.filter((s) =>
              pending.runningBefore.includes(s),
            ),
          },
          approvedGrants: Object.fromEntries(
            serviceIds.map((s) => [s, next.approvedGrants[s] ?? []]),
          ),
        },
        signal,
        pin.transactionId,
      );
      if (result.transactionId !== pin.transactionId) throw mismatch();
      pin.digest = digest(repository(hash)?.manifests);
    }
    for (const { id: integrationId, artifact, sha256 } of next.manifest.integrations ?? []) {
      const pin = next.integrations[integrationId];
      if (!pin) throw mismatch();
      const result = await stores.integrations.publish(
        {
          kind: "catalogIntegration.publish",
          extensionId: id,
          integrationId,
          source: { kind: "artifact", url: artifact, sha256 },
        },
        signal,
        pin.transactionId,
      );
      if (result.transactionId !== pin.transactionId) throw mismatch();
      pin.digest = digest(integrations().get(integrationId)?.files);
    }
    verify(next);
    services.writeExtensionRecord(infraDir, record);
  }
  async function settle(record: Intent, outcome: "rollback" | "commit" | "release") {
    const { id, next } = record;
    for (const [hash, pin] of Object.entries(next.repositories)) {
      const pending = repository(hash)?.pending;
      if (
        pending &&
        (pending.next.extensionId !== id || pending.transactionId !== pin.transactionId)
      )
        throw mismatch();
    }
    const installed = integrations();
    for (const [component, pin] of Object.entries(next.integrations)) {
      const pending = installed.get(component)?.pending;
      if (
        pending &&
        (pending.next.extensionId !== id || pending.transactionId !== pin.transactionId)
      )
        throw mismatch();
    }
    if (outcome === "rollback") {
      await stores.store.recover();
      await stores.integrations.recover();
    }
    if (outcome !== "release")
      for (const [integrationId, pin] of Object.entries(next.integrations))
        await stores.integrations.settle({
          kind: "catalogIntegration.settle",
          integrationId,
          transactionId: pin.transactionId,
          outcome,
        });
    for (const [repository, pin] of Object.entries(next.repositories))
      await stores.store.settle({
        kind: "serviceRepository.settle",
        repository,
        transactionId: pin.transactionId,
        outcome,
      });
  }
  async function removeCode({ id, next }: Intent) {
    const names = new Set(next.manifest.services?.map((s) => s.service));
    if ((await stackContainers(infraDir)).some((c) => names.has(c.serviceId))) throw mismatch();
    for (const [integrationId, pin] of Object.entries(next.integrations)) {
      const child = integrations().get(integrationId);
      const path = join(paths.customIntegrations, integrationId);
      if (
        (existsSync(path) && (!child || !services.verifyIntegrationFiles(path, child.files))) ||
        (child && (child.extensionId !== id || digest(child.files) !== pin.digest))
      )
        throw mismatch();
      await stores.integrations.remove(
        { kind: "catalogIntegration.remove", integrationId, extensionId: id },
        signal,
        pin.transactionId,
      );
    }
    for (const [hash, pin] of Object.entries(next.repositories)) {
      const child = repository(hash);
      if (
        child &&
        (child.extensionId !== id ||
          child.commit !== pin.commit ||
          digest(child.manifests) !== pin.digest)
      )
        throw mismatch();
      const dir = join(paths.community, hash);
      if (existsSync(dir)) {
        if (!child) throw mismatch();
        try {
          services.verifyRecordedRepository(dir, child);
        } catch (error) {
          if (!(error instanceof services.RecordedRepositoryIncompatible)) throw error;
        }
      }
      await stores.store.remove(
        { kind: "serviceRepository.remove", repository: hash, extensionId: id },
        signal,
        { inspectOwnedServices: () => stackContainers(infraDir) },
        undefined,
        pin.transactionId,
      );
    }
    verify(next);
  }
  async function baseline(id: string, review?: Review) {
    const volumes = await inspectHostVolumes(
      infraDir,
      id,
      [...(review?.inspected.values() ?? [])].map((s) => s.manifest),
      signal,
    );
    const networks = await resources.labelled("network", id, signal);
    const grants = [];
    for (const role of review?.preview.databaseRoles ?? []) {
      const current = services.parseRoleInspection(
        await roles.run(["inspect", role.name], {
          timeoutMs: services.EXTENSION_ROLE_PROVISION_TIMEOUT_MS,
        }),
      );
      if (
        current.state === "absent" &&
        !existsSync(services.provisionedRoleStateFile(infraDir, role.name))
      )
        continue;
      if (current.state !== "tagged" || current.extensionId !== id) throw mismatch();
      const grant = services.recordedRoleGrant(infraDir, id, role.name);
      if (!grant) throw mismatch();
      grants.push(grant);
    }
    return {
      volumes,
      networks,
      roles: grants.map((g) => g.role),
      schemas: grants.flatMap((g) => g.schemas),
      grants,
    };
  }
  async function provision(id: string) {
    const result = await services.provisionExtensionDatabaseRoles(infraDir, id, roles);
    if (result.refused.length) throw Error("Database role ownership could not be established");
  }
  async function dropResources({ id, pending, next }: Intent, undo: boolean) {
    const before = pending.resourcesBefore;
    if (
      undo &&
      [...Object.values(next.repositories), ...Object.values(next.integrations)].some(
        (pin) => pin.digest === "0".repeat(64),
      )
    )
      return;
    const names = undo
      ? (pending.roles ?? []).filter(
          (r) =>
            !before.roles.includes(r) && existsSync(services.provisionedRoleStateFile(infraDir, r)),
        )
      : next.retainedClaims?.filter((c) => c.kind === "database-role").map((c) => c.name);
    if (!undo) {
      const existing = await baseline(id);
      for (const group of ["volume", "network"] as const) {
        const key = group === "volume" ? "volumes" : "networks";
        const listed = (await helperDocker([group, "ls", "--format", "{{.Name}}"])).split("\n");
        if (
          [...before[key], ...(group === "volume" ? (next.retainedVolumes ?? []) : [])].some(
            (name) => listed.includes(name) && !existing[key].includes(name),
          ) ||
          existing[key].some((name) => !before[key].includes(name))
        )
          throw mismatch();
      }
      const ids = new Set(next.manifest.services?.map((s) => s.service));
      if ((await stackContainers(infraDir)).some((c) => ids.has(c.serviceId)))
        throw Error("An extension container is still present");
      for (const name of existing.volumes)
        if (await helperDocker(["ps", "-a", "--filter", `volume=${name}`, "-q"]))
          throw Error("An extension volume is still attached");
    }
    const removed = await services.removeExtensionDatabaseRoles(
      infraDir,
      { extensionId: id, roles: names ?? [] },
      roles,
    );
    if (removed.refused.length) throw mismatch();
    if (undo && before.grants?.length) {
      const restored = await services.restoreRoleGrants(infraDir, id, roles, before.grants);
      if (restored.refused.length) throw mismatch();
    }
    if (undo && !pending.revision) return;
    const result = await resources.removeVolumes(
      { extensionId: id, ...(undo ? { keep: before.volumes } : {}) },
      signal,
    );
    if (result.inUse.length || result.platformOwned.length) throw mismatch();
    await removeNetworks(id, undo ? before.networks : []);
  }
  async function removeNetworks(id: string, keep: string[] = []) {
    if ((await resources.removeNetworks({ extensionId: id, keep }, signal)).inUse.length)
      throw Error("Extension networks are still attached");
  }
  async function removeContainers(record: Intent, undo = false) {
    const names = new Set(record.next.manifest.services?.map((s) => s.service));
    for (const c of await stackContainers(infraDir)) {
      if (!names.has(c.serviceId)) continue;
      if (!c.containerId || builtIns.has(c.serviceId)) throw mismatch();
      if (undo && c.revisionId !== record.pending.revision) continue;
      await rememberExtensionMounts(infraDir, record.id, c.containerId, async (args) => ({
        stdout: await helperDocker(args),
      }));
      await helperDocker(["container", "rm", "-f", c.containerId]);
    }
  }
  return {
    baseline,
    verify,
    publish,
    settle,
    provision,
    removeContainers,
    removeCode,
    dropResources,
    removeNetworks,
  };
}
