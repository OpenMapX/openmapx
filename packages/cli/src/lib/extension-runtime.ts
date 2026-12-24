import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { services } from "@openmapx/core/server";
import { parse } from "yaml";
import { renderComposeWithWriter } from "../commands/compose";
import { inspectListedContainers } from "../release-helper/render";
import { type Intent, inspectHostVolumes } from "./extension-components";
import { hostConvergeEffects as effects, waitForRecreatedService } from "./host-converge";
import { currentHostLease } from "./host-effect";
import { repoPaths } from "./paths";
import { releaseDataAdmission } from "./release-data-admission";
import { selectedReleaseServiceFiles } from "./release-service-files";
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
    : roots.filter((s) => !ids.has(s) && !pending.deselectedRoots?.includes(s));
}

export class ExtensionSelectionError extends Error {}

/** Check the same transitive selection the render will use, one root at a time.
 * Call under the generation writer, before any checkout is removed. */
export function checkDependentRoots(
  record: Intent,
  registry: services.ServiceRegistry,
  published: boolean,
  deselect: string[] = [],
) {
  const { id, next, pending } = record;
  const owned = next.manifest.services?.map((s) => s.service) ?? [];
  const loaded = registry.list();
  const blockers = pending.selectionBefore.roots.flatMap((root) => {
    if (owned.includes(root)) return [];
    const { enabledIds } = services.expandServiceSelection(loaded, [root]);
    const required = owned.filter((s) => enabledIds.has(s));
    return required.length ? [{ root, required, owner: registry.get(root)?.extension?.id }] : [];
  });
  if (deselect.length) {
    if (
      !published ||
      pending.revision ||
      deselect.some((root) => !blockers.some((b) => b.root === root))
    )
      throw new ExtensionSelectionError(
        "Only a listed blocking root can be deselected during recovery.",
      );
    // Persist consent before changing selection so a lost reply needs no new input.
    pending.deselectedRoots = [...new Set([...(pending.deselectedRoots ?? []), ...deselect])];
    services.writeExtensionRecord(repoPaths().infraDir, record);
  }
  const remaining = blockers.filter((b) => !pending.deselectedRoots?.includes(b.root));
  if (remaining.length)
    throw new ExtensionSelectionError(
      remaining
        .map(({ root, required, owner }) => {
          const command = published
            ? `openmapx ext disable ${id} --deselect ${root}`
            : `openmapx services disable ${root}`;
          return `${root}${owner ? ` (${owner})` : ""} requires ${required.join(", ")}. Run ${command}.`;
        })
        .join(" "),
    );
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
      applyServiceSelection(registry, { explicitIds: roots });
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
        const selected = await selectedReleaseServiceFiles(
          services.readGenerationConfiguration(infraDir, pending.revision).release,
        );
        await services.makeGenerationCurrent(infraDir, pending.revision, {
          finishStack: {
            services: registry.list(),
            releaseServiceFiles: selected && selected !== "none" ? selected.files : undefined,
          },
          writer,
          expectedCurrentRevisionId: pending.revision,
          desiredSelection: services.readDesiredSelection(infraDir),
        });
        return pending.revision;
      }
      current(infraDir, pending.revisionBefore);
      const id = `cfg1_${randomBytes(32).toString("base64url")}`;
      pending.revision = id;
      services.writeExtensionRecord(infraDir, record);
      if (!equal(live, roots)) writeServiceSelection({ selected: roots });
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
  if (pending.revisionBefore && pending.consumers === undefined) {
    const before = pending.consumerBaseline ?? pending.revisionBefore;
    pending.consumers = Object.keys(services.PLATFORM_CAPABILITY_CONSUMERS).filter(
      (id) =>
        pending.supersededConsumers?.includes(id) ||
        (pending.runningBefore.includes(id) &&
          consumerInputs(infraDir, before, id) !== consumerInputs(infraDir, revision, id)),
    );
    if (pending.phase === "prepared" && pending.consumers.length) await consumerImages(record);
    services.writeExtensionRecord(infraDir, record);
  }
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
  await startAndWait(registry, targets, revision, signal, record);
}

function consumerInputs(infra: string, revision: string, id: string) {
  const compose = parse(
    readFileSync(services.configurationGenerationComposeFile(infra, revision), "utf8"),
  );
  const endpoints = compose.services?.[id]?.environment?.[services.CAPABILITY_ENDPOINTS_ENV];
  const tokens =
    services
      .readGenerationConfiguration(infra, revision)
      .serviceSecrets.find((s) => s.serviceId === id)?.values ?? {};
  return services.fingerprintJson({
    endpoints,
    tokens: Object.fromEntries(
      Object.entries(tokens).filter(([key]) => key.startsWith(services.CAPABILITY_SECRET_PREFIX)),
    ),
  });
}

async function startAndWait(
  registry: Awaited<ReturnType<typeof loadedRegistry>>,
  ids: string[],
  revision: string,
  signal: AbortSignal,
  intent?: Intent,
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
    {
      action: "start",
      // Rollback restores only services from the saved running set.
      noDeps: !intent,
      forceRecreate: true,
      beforeDependencies:
        intent?.pending.phase === "prepared"
          ? (dependencies) => {
              if (dependencies.some((id) => !lease.targets.includes(id))) throw changed();
              intent.pending.dependencies = dependencies.filter((id) => !ids.includes(id));
              services.writeExtensionRecord(infraDir, intent);
            }
          : undefined,
    },
    () => lease.owner.deadlineAt,
    async () => {
      signal.throwIfAborted();
      current(infraDir, revision);
    },
  );
  await start(revision, signal);
  await verifyRunning(registry, ids, revision, signal);
}

async function verifyRunning(
  registry: Awaited<ReturnType<typeof loadedRegistry>>,
  ids: string[],
  revision: string,
  signal: AbortSignal,
) {
  if (!ids.length) return;
  const { infraDir } = repoPaths();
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
  const containers = await effects.inventory(infraDir);
  const images = services.readGenerationImageIds(infraDir, revision);
  for (const id of ids) {
    const live = containers.filter((c) => c.serviceId === id);
    const reference = services.configurationImageReference(
      readFileSync(services.configurationGenerationComposeFile(infraDir, revision), "utf8"),
      id,
    );
    const expected = images[id] ?? (await effects.imageIdOf(reference));
    if (
      !expected ||
      live.length !== 1 ||
      live[0]?.imageId !== expected ||
      live[0]?.revisionId !== revision
    )
      throw Error("The running extension image does not match the reviewed generation");
  }
}

export function assertRecoveryBase(record: Intent) {
  const { infraDir } = repoPaths();
  const { pending } = record;
  const revision = services.currentConfigurationGeneration(infraDir);
  if (
    pending.revisionBefore &&
    revision !== pending.revisionBefore &&
    revision !== pending.revision
  )
    throw changed();
  const desired = services.readDesiredSelection(infraDir);
  const before = pending.selectionBefore;
  if (desired.source === before.source && equal(desired.roots, before.roots)) return;
  if (!pending.revision || desired.source !== "file" || !equal(desired.roots, plannedRoots(record)))
    throw changed();
}

export async function restoreRuntime(record: Intent, signal: AbortSignal) {
  const { infraDir, root } = repoPaths();
  const { pending } = record;
  const before = pending.revisionBefore;
  if (!before || !pending.revision) return;
  await services.withConfigurationGenerationWriter(infraDir, async (writer) => {
    assertRecoveryBase(record);
    await services.makeGenerationCurrent(infraDir, before, {
      writer,
      expectedCurrentRevisionId: services.currentConfigurationGeneration(infraDir),
      desiredSelection: pending.selectionBefore,
    });
  });
  await effects.applyLinks(root, before);
  const registry = await loadedRegistry();
  applyServiceSelection(registry, {
    explicitIds: services.readGenerationConfiguration(infraDir, before).selectedRoots,
  });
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

/** The consumer fence may have outlived a service start. Check the owner again on replay. */
export async function repairOwnedServices(record: Intent, signal: AbortSignal) {
  if (record.next.state !== "enabled") return;
  const { infraDir } = repoPaths();
  const revision = record.pending.revision;
  current(infraDir, revision);
  const registry = await loadedRegistry();
  applyServiceSelection(registry, {
    explicitIds: services.readGenerationConfiguration(infraDir, revision).selectedRoots,
  });
  const ids = registry
    .enabled()
    .filter((s) => s.extension?.id === record.id)
    .map((s) => s.manifest.id);
  const inventory = await effects.inventory(infraDir);
  const missing = ids.filter(
    (id) =>
      !inventory.some(
        (c) => c.serviceId === id && c.state === "running" && c.revisionId === revision,
      ),
  );
  if (missing.length) await startAndWait(registry, missing, revision, signal, record);
  await verifyRunning(
    registry,
    ids.filter((id) => !missing.includes(id)),
    revision,
    signal,
  );
}

/** A disable takes over the old fence before it changes the running services. */
export async function releaseSupersededFence(record: Intent) {
  const { pending } = record;
  const { fence, superseded, revisionBefore } = pending;
  if (!fence || !superseded || !revisionBefore) throw changed();
  const { infraDir, root: rootDir } = repoPaths();
  const updateId = fence.id;
  if (fence.phase === "preparing") {
    await releaseDataAdmission.settle({
      rootDir,
      updateId,
      owner: fence.owner,
      fromRevisionId: revisionBefore,
      manifestDigest: services.sha256Hex(Buffer.from(superseded)),
      outcome: "unused",
    });
  } else
    await releaseDataAdmission.settle({
      rootDir,
      updateId,
      outcome: fence.phase === "applied" ? "applied" : "contained",
    });
  delete pending.fence;
  services.writeExtensionRecord(infraDir, record);
}

async function consumerImages({ pending }: Intent) {
  const { infraDir } = repoPaths();
  const { revision } = pending;
  current(infraDir, revision);
  const images = services.readGenerationImageIds(
    infraDir,
    pending.consumerBaseline ?? pending.revisionBefore ?? revision,
  );
  const compose = readFileSync(
    services.configurationGenerationComposeFile(infraDir, revision),
    "utf8",
  );
  for (const id of pending.consumers ?? []) {
    const reference = services.configurationImageReference(compose, id);
    if (!images[id] || (await effects.imageIdOf(reference)) !== images[id])
      throw Error("Consumer image changed");
  }
  return images;
}

export async function refreshConsumers(record: Intent, signal: AbortSignal) {
  const { infraDir, root } = repoPaths();
  const { pending } = record;
  if (!pending.consumers?.length) return;
  const revision = pending.revision;
  current(infraDir, revision);
  const images = await consumerImages(record);
  const lease = currentHostLease();
  if (!lease) throw changed();
  const manifestDigest = services.sha256Hex(Buffer.from(pending.transactionId));
  if (!pending.fence) {
    pending.fence = { id: randomUUID(), owner: lease.owner, phase: "preparing" };
    services.writeExtensionRecord(infraDir, record);
    await releaseDataAdmission.prepare(
      {
        rootDir: root,
        updateId: pending.fence.id,
        owner: lease.owner,
        fromRevisionId: revision,
        manifestDigest,
      },
      signal,
    );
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
  const repairing = fence.phase === "prepared";
  if (repairing) await releaseDataAdmission.verify({ rootDir: root, updateId, manifestDigest });
  else await releaseDataAdmission.settle({ rootDir: root, updateId, outcome: "applied" });
  for (const serviceId of pending.consumers) {
    current(infraDir, revision);
    const expected: string | undefined = images[serviceId];
    const inventory = (await effects.inventory(infraDir)).filter((c) => c.serviceId === serviceId);
    if (
      !expected ||
      inventory.length > 1 ||
      (inventory.length && inventory[0]?.imageId !== expected)
    )
      throw Error("Consumer image changed");
    const stale =
      inventory[0]?.revisionId !== revision ||
      inventory[0]?.state !== "running" ||
      (await effects.drift(infraDir, revision, inventory))[serviceId] !== "current";
    if (stale) {
      if (!repairing) {
        delete pending.fence;
        services.writeExtensionRecord(infraDir, record);
        return refreshConsumers(record, signal);
      }
      await effects.recreate({ infraDir, revisionId: revision, serviceId, signal });
    } else await waitForRecreatedService(serviceId, signal);
    const after = (await effects.inventory(infraDir)).filter((c) => c.serviceId === serviceId);
    if (
      after.length !== 1 ||
      after[0]?.imageId !== expected ||
      after[0].state !== "running" ||
      after[0].revisionId !== revision ||
      (await effects.drift(infraDir, revision, after))[serviceId] !== "current"
    )
      throw Error("Consumer refresh unconfirmed");
  }
  if (!repairing) return;
  fence.phase = "applied";
  services.writeExtensionRecord(infraDir, record);
  await releaseDataAdmission.settle({ rootDir: root, updateId, outcome: "applied" });
}
