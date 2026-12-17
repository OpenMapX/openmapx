import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { services } from "@openmapx/core/server";
import { renderComposeWithWriter } from "../commands/compose";
import { inspectListedContainers } from "../release-helper/render";
import { type Intent, inspectHostVolumes } from "./extension-components";
import { hostConvergeEffects as effects, waitForRecreatedService } from "./host-converge";
import { currentHostLease } from "./host-effect";
import { repoPaths } from "./paths";
import { releaseDataAdmission } from "./release-data-admission";
import { leasedServiceStart } from "./service-lifecycle";
import {
  applyServiceSelection,
  selectedRootsForEdit,
  writeServiceSelection,
} from "./service-selection";

const equal = (a: string[], b: string[]) =>
  services.fingerprintJson([...a].sort()) === services.fingerprintJson([...b].sort());
const changed = () => Error("The selection or generation changed during the extension operation");
function current(infra: string, revision?: string): asserts revision is string {
  if (!revision || services.currentConfigurationGeneration(infra) !== revision) throw changed();
}
export async function loadedRegistry() {
  const registry = new services.ServiceRegistry({ rootDir: repoPaths().root });
  await registry.load();
  return registry;
}
function plannedRoots({ pending, next }: Intent) {
  const roots = pending.selectionBefore.roots;
  const ids = new Set(next.manifest.services?.map((s) => s.service));
  return next.state === "enabled"
    ? [...new Set([...roots, ...pending.addedRoots])]
    : roots.filter((s) => !ids.has(s));
}

export async function renderExtension(record: Intent, signal: AbortSignal) {
  const { infraDir } = repoPaths();
  const { pending, next } = record;
  const roots = plannedRoots(record);
  const registry = await loadedRegistry();
  const revision = await services.withConfigurationGenerationWriter(
    infraDir,
    async (writer) => {
      const live = selectedRootsForEdit();
      if (!equal(live, roots) && !equal(live, pending.selectionBefore.roots)) throw changed();
      const applied = applyServiceSelection(registry, { explicitIds: roots });
      const reachable = registry
        .list()
        .filter((s) => !s.isBuiltIn && s.manifest.requests?.reachableByPlatform);
      if (
        reachable.length >
        services.extensionsSubnetCommunityCapacity(services.readExtensionsSubnet())
      )
        throw Error("Extensions network capacity exceeded");
      const disabled = new Set(
        services
          .extensionRecords(infraDir)
          .filter((r) => r.next.state !== "enabled")
          .map((r) => r.id),
      );
      if (registry.enabled().some((s) => s.extension && disabled.has(s.extension.id)))
        throw Error("An enabled service requires a disabled extension");
      if (
        pending.revision &&
        services.currentConfigurationGeneration(infraDir) === pending.revision
      ) {
        if (!equal(live, roots)) throw changed();
        return pending.revision;
      }
      current(infraDir, pending.revisionBefore);
      const id = `cfg1_${randomBytes(32).toString("base64url")}`;
      pending.revision = id;
      services.writeExtensionRecord(infraDir, record);
      if (!equal(live, roots)) writeServiceSelection({ selected: applied.requestedIds });
      await renderComposeWithWriter(
        {
          revisionId: id,
          expectedCurrentRevisionId: pending.revisionBefore,
          extensionTransactionId: pending.transactionId,
          pullMissingImages: true,
        },
        writer,
      );
      return id;
    },
    signal,
  );
  await effects.applyLinks(repoPaths().root, revision);
  if (next.state !== "enabled") return;
  const targets = registry
    .enabled()
    .filter(
      (s) =>
        s.extension?.id === record.id &&
        (!pending.changedServices || pending.changedServices.includes(s.manifest.id)),
    )
    .map((s) => s.manifest.id);
  await startAndWait(registry, targets, revision, signal);
}

async function startAndWait(
  registry: Awaited<ReturnType<typeof loadedRegistry>>,
  ids: string[],
  revision: string,
  signal: AbortSignal,
) {
  if (!ids.length) return;
  const { infraDir } = repoPaths();
  const lease = currentHostLease();
  if (!lease || ids.some((id) => !lease.targets.includes(id))) throw changed();
  const selected = registry.enabled().filter((s) => ids.includes(s.manifest.id));
  const owner = selected[0]?.extension?.id;
  if (!owner || selected.length !== ids.length || selected.some((s) => s.extension?.id !== owner))
    throw changed();
  await inspectHostVolumes(
    infraDir,
    owner,
    selected.map((s) => s.manifest),
    signal,
  );
  const { start } = await leasedServiceStart(
    registry,
    ids,
    { action: "start" },
    () => lease.owner.deadlineAt,
    async () => {
      signal.throwIfAborted();
      current(infraDir, revision);
    },
  );
  await start(revision, signal);
  await services.waitForExtensionServicesHealthy(
    ids.map((id) => ({ id, hasHealthcheck: !!registry.get(id)?.manifest.container.healthcheck })),
    {
      signal,
      read: async () => {
        const inventory = (await effects.inventory(infraDir)).filter((c) =>
          ids.includes(c.serviceId),
        );
        const lines = await inspectListedContainers(
          inventory.flatMap((c) => (c.containerId ? [c.containerId] : [])),
          '{"service":{{json (index .Config.Labels "com.docker.compose.service")}},"state":{{json .State.Status}},"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}"none"{{end}},"startedAt":{{json .State.StartedAt}},"restartCount":{{.RestartCount}}}',
        );
        return lines.map((line) => JSON.parse(line) as services.ServiceObservation);
      },
    },
  );
  current(infraDir, revision);
}

export async function restoreRuntime(record: Intent, signal: AbortSignal) {
  const { infraDir, root } = repoPaths();
  const { pending } = record;
  const before = pending.revisionBefore;
  if (!before || !pending.revision) return;
  const revision = services.currentConfigurationGeneration(infraDir);
  if (revision !== before && revision !== pending.revision) throw changed();
  await services.withConfigurationGenerationWriter(infraDir, async () => {
    const desired = selectedRootsForEdit();
    if (!equal(desired, plannedRoots(record)) && !equal(desired, pending.selectionBefore.roots))
      throw changed();
    if (pending.selectionBefore.source === "default") services.removeServiceSelectionFile(infraDir);
    else writeServiceSelection({ selected: pending.selectionBefore.roots });
  });
  await services.makeGenerationCurrent(infraDir, before, { expectedCurrentRevisionId: revision });
  await effects.applyLinks(root, before);
  const registry = await loadedRegistry();
  applyServiceSelection(registry);
  await startAndWait(
    registry,
    registry
      .list()
      .filter((s) => s.extension?.id === record.id && pending.runningBefore.includes(s.manifest.id))
      .map((s) => s.manifest.id),
    before,
    signal,
  );
}

export async function refreshConsumers(record: Intent, signal: AbortSignal) {
  const { infraDir, root } = repoPaths();
  const { pending } = record;
  if (!pending.consumers?.length) return;
  const revision = pending.revision;
  current(infraDir, revision);
  const lease = currentHostLease();
  if (!lease) throw changed();
  const manifestDigest = services.sha256Hex(Buffer.from(pending.transactionId));
  if (!pending.fence) {
    pending.fence = { id: randomUUID(), owner: lease.owner, phase: "preparing" };
    services.writeExtensionRecord(infraDir, record);
    await releaseDataAdmission.prepare({
      rootDir: root,
      updateId: pending.fence.id,
      owner: lease.owner,
      fromRevisionId: revision,
      manifestDigest,
    });
    pending.fence.phase = "prepared";
    services.writeExtensionRecord(infraDir, record);
  }
  const fence = pending.fence;
  const updateId = fence.id;
  if (fence.phase === "preparing") {
    await releaseDataAdmission.settle({
      rootDir: root,
      updateId,
      owner: fence.owner,
      fromRevisionId: revision,
      manifestDigest,
      outcome: "unused",
    });
    delete pending.fence;
    services.writeExtensionRecord(infraDir, record);
    return refreshConsumers(record, signal);
  }
  if (fence.phase === "prepared") {
    await releaseDataAdmission.verify({ rootDir: root, updateId, manifestDigest });
    for (const serviceId of pending.consumers) {
      current(infraDir, revision);
      const reference = services.configurationImageReference(
        readFileSync(services.configurationGenerationComposeFile(infraDir, revision), "utf8"),
        serviceId,
      );
      const expected = services.readGenerationImageIds(
        infraDir,
        pending.revisionBefore ?? revision,
      )[serviceId];
      const inventory = (await effects.inventory(infraDir)).filter(
        (c) => c.serviceId === serviceId,
      );
      if (
        !expected ||
        inventory.length > 1 ||
        (inventory.length && inventory[0]?.imageId !== expected) ||
        (await effects.imageIdOf(reference)) !== expected
      )
        throw Error("Consumer image changed");
      if (inventory[0]?.revisionId !== revision || inventory[0]?.state !== "running")
        await effects.recreate({ infraDir, revisionId: revision, serviceId, signal });
      else await waitForRecreatedService(serviceId, signal);
      const after = (await effects.inventory(infraDir)).filter((c) => c.serviceId === serviceId);
      if (
        after.length !== 1 ||
        after[0]?.imageId !== expected ||
        after[0].state !== "running" ||
        (await effects.drift(infraDir, revision, after))[serviceId] !== "current"
      )
        throw Error("Consumer refresh unconfirmed");
    }
    fence.phase = "applied";
    services.writeExtensionRecord(infraDir, record);
  }
  await releaseDataAdmission.settle({ rootDir: root, updateId, outcome: "applied" });
}
