import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { prepareExtensionBackup, recoverExtensionBackup } from "../commands/backup";
import { ctxFromRepo, listRunningServices, readBackupDatabaseState } from "./backup-common";
import { requireReviewedConfirmation } from "./extension-admin";
import {
  extensionComponents,
  type Intent,
  reviewedDecision,
  transaction,
} from "./extension-components";
import { reviewHostExtension, sendHostExtension } from "./extension-host";
import {
  loadedRegistry,
  refreshConsumers,
  renderExtension,
  restoreRuntime,
} from "./extension-runtime";
import { type SettingInputs, stageHostValues } from "./extension-values";
import { hostEffectUnreported, registeredServiceIds, withHostTargets } from "./host-effect";
import { hostOnlyRefusal } from "./host-only";
import { openUpdateRefusal } from "./open-update-guard";
import { repoPaths } from "./paths";
import { applyServiceSelection, selectedRootsForEdit } from "./service-selection";

type Change = { id: string } & (
  | ({ action: "install" | "update"; confirmation: string; manifestUrl?: string } & SettingInputs)
  | { action: "enable" | "disable" | "remove" | "recover" }
  | { action: "purge"; confirmed: boolean }
  | ({ action: "settings" } & SettingInputs)
);
type Review = Awaited<ReturnType<typeof reviewHostExtension>>;
const serviceIds = (decision?: services.ExtensionDecision | null) =>
  decision?.manifest.services?.map((s) => s.service) ?? [];
const interrupted = () =>
  Error("Extension preparation was undone. Review and run the change again.");
function stable(infra: string, next: services.ExtensionDecision) {
  services.writeExtensionRecord(infra, {
    version: 1,
    id: next.manifest.id,
    previous: null,
    next,
    pending: null,
  });
}
function cleanup(infra: string, record: Intent, keep?: string | null) {
  for (const ref of [
    record.pending.deltaRef,
    record.previous?.settingsRef,
    record.next.settingsRef,
  ]) {
    if (ref && ref !== keep) services.forgetExtensionValues(infra, record.id, ref);
  }
}
async function reconcile(infra: string, { next, id, pending }: Intent) {
  const deltas = pending.deltaRef
    ? services.readExtensionValues(infra, { ...next, settingsRef: pending.deltaRef })
    : [];
  await sendHostExtension({
    action: "reconcile",
    target: { id, transactionId: next.transactionId, deltas },
  });
}
async function undo(infra: string, record: Intent, signal: AbortSignal) {
  const { id, previous, pending } = record;
  if (await recoverExtensionBackup(id)) {
    cleanup(infra, record, previous?.settingsRef);
    return;
  }
  const store = extensionComponents(infra, signal);
  if (pending.revision) await store.removeContainers(record, true);
  const installing = pending.action === "install" || pending.action === "update";
  if (installing) {
    await store.settle(record, "rollback");
    await store.dropResources(record, true);
  }
  await restoreRuntime(record, signal);
  if (installing) await store.settle(record, "release");
  if (previous) stable(infra, previous);
  else services.deleteExtensionRecord(infra, id, pending.transactionId);
  cleanup(infra, record, previous?.settingsRef);
}
async function finish(infra: string, record: Intent, signal: AbortSignal, replay: boolean) {
  const { id, next, pending } = record;
  const store = extensionComponents(infra, signal);
  if (pending.action === "purge") {
    store.verify(next);
    await store.dropResources(record, false);
    await reconcile(infra, record);
    cleanup(infra, record);
    services.deleteExtensionRecord(infra, id, pending.transactionId);
    return;
  }
  if (pending.fence) {
    // All child settlements and hardlinks precede the fence. Repeating them
    // while Data Manager is excluded can block the very recovery we need.
    store.verify(next);
  } else if (next.state === "retained") {
    await store.removeCode(record);
    await store.removeNetworks(id);
    await renderExtension(record, signal);
    await reconcile(infra, record);
  } else {
    store.verify(next);
    if (pending.action === "disable" || pending.action === "remove") {
      // Confirm unload in the live API before removing a single container.
      // A revision is reserved only after unload. A failed switch can
      // temporarily leave the API's selection projection unavailable.
      if (!pending.revision) await reconcile(infra, record);
      if (pending.superseded) await store.settle(record, "commit");
      await store.removeContainers(record);
      if (pending.action === "remove") {
        const transactionId = transaction();
        const removing: Intent = {
          ...record,
          previous: next,
          next: { ...next, state: "retained", transactionId },
          pending: { ...pending, transactionId },
        };
        services.writeExtensionRecord(infra, removing);
        return finish(infra, removing, signal, false);
      }
      await renderExtension(record, signal);
    } else if (replay) {
      if (next.state === "enabled" && pending.action !== "settings")
        await sendHostExtension({
          action: "preflight",
          target: { id, operation: "resume", transactionId: pending.transactionId },
        });
      await renderExtension(record, signal);
    }
    await reconcile(infra, record);
    if (pending.action === "install" || pending.action === "update")
      await store.settle(record, "commit");
  }
  await refreshConsumers(record, signal);
  stable(infra, next);
  cleanup(infra, record, next.settingsRef);
}

async function begin(
  input: Change,
  old: services.ExtensionRecord | null,
  review: Review | undefined,
  signal: AbortSignal,
) {
  const { id, action } = input;
  if (action === "recover") return;
  const { infraDir: infra } = repoPaths();
  const prior = old?.next;
  const store = extensionComponents(infra, signal);
  const registry = await loadedRegistry();
  const selectionBefore = services.readDesiredSelection(infra);
  selectedRootsForEdit();
  applyServiceSelection(registry);
  if (prior)
    store.verify(
      action === "disable" || action === "remove" ? { ...prior, state: "disabled" } : prior,
    );
  let next: services.ExtensionDecision;
  if (action === "install" || action === "update") {
    if (
      !review ||
      review.resolved.manifest.id !== id ||
      (action === "install"
        ? review.resolved.installedVersion !== null || (prior && prior.state !== "retained")
        : !prior ||
          prior.state === "retained" ||
          prior.manifest.version !== review.resolved.installedVersion)
    )
      throw Error("The reviewed extension changed");
    requireReviewedConfirmation(review.preview, input.confirmation);
    next = reviewedDecision(review);
  } else {
    if (!prior || (prior.state === "retained") !== (action === "purge"))
      throw Error("Extension state does not allow this operation");
    if (action === "purge" && !input.confirmed)
      throw Error("Confirm permanent removal of extension data");
    const result = await sendHostExtension({
      action: "preflight",
      target: {
        id,
        operation: action,
        ...(old?.pending ? { transactionId: old.pending.transactionId } : {}),
      },
    });
    if (result.outcome !== "admitted") throw Error("Extension preflight refused");
    next = {
      ...prior,
      transactionId: transaction(),
      state:
        action === "enable"
          ? "enabled"
          : action === "remove" || action === "disable"
            ? "disabled"
            : prior.state,
    };
    if (action === "remove") next.retainedClaims = result.claims;
    if (
      action === "purge" &&
      services.fingerprintJson(result.claims) !== services.fingerprintJson(prior.retainedClaims)
    )
      throw Error("Retained claims changed");
  }
  const revisionBefore = services.currentConfigurationGeneration(infra);
  if (!revisionBefore) throw Error("An applied configuration is required");
  const runningBefore = [...(await listRunningServices(ctxFromRepo()))];
  const provided = new Set([
    ...registry
      .list()
      .filter((s) => s.extension?.id === id)
      .flatMap((s) => services.getProvidedCapabilityNames(s.manifest.provides)),
    ...(review?.preview.providedCapabilities.map((c) => c.capability) ?? []),
  ]);
  const consumers = Object.entries(services.PLATFORM_CAPABILITY_CONSUMERS)
    .filter(
      ([consumer, kinds]) => runningBefore.includes(consumer) && kinds.some((k) => provided.has(k)),
    )
    .map(([consumer]) => consumer);
  const addedRoots = (next.manifest.services ?? [])
    .filter(
      (s) =>
        !selectionBefore.roots.includes(s.service) &&
        (!s.optional || registry.get(s.service)?.enabled),
    )
    .map((s) => s.service);
  const record: Intent = {
    version: 1,
    id,
    previous: prior ?? null,
    next,
    pending: {
      action,
      phase: "prepared",
      transactionId: next.transactionId,
      revisionBefore,
      selectionBefore,
      runningBefore,
      consumers,
      addedRoots,
      resourcesBefore: await store.baseline(id, review),
      roles: review?.preview.databaseRoles.map((r) => r.name) ?? [],
    },
  };
  if (action === "remove") next.retainedVolumes = record.pending.resourcesBefore.volumes;
  if (old?.pending) {
    record.previous = old.previous;
    record.pending.superseded = old.next.transactionId;
    record.pending.deltaRef = old.pending.deltaRef;
  }
  if (action === "disable" || action === "remove" || action === "purge") {
    record.pending.phase = "published";
    services.writeExtensionRecord(infra, record);
  } else {
    if (action === "install" || action === "update" || action === "settings")
      await stageHostValues(
        infra,
        record,
        input,
        review?.inspected ?? new Map(registry.list().map((s) => [s.manifest.id, s])),
        review?.transfers,
      );
    if (action === "update") await prepareExtensionBackup(record, registry);
    else services.writeExtensionRecord(infra, record);
    if (review) {
      await store.publish(record);
      await store.provision(id);
    }
    await renderExtension(record, signal);
    record.pending.phase = "published";
    services.writeExtensionRecord(infra, record);
  }
  await finish(infra, record, signal, false);
}

/** Library entry point. Production commands continue to enqueue the agent-backed jobs. */
export async function executeExtensionChange(
  input: Change,
  signal = AbortSignal.timeout(2 * 3600_000),
) {
  const { infraDir: infra } = repoPaths();
  const { id, action } = input;
  const refusal = hostOnlyRefusal(`ext ${action}`);
  if (refusal) throw Error(refusal);
  const initial = services.readExtensionRecord(infra, id);
  const base = () =>
    services.fingerprintJson({
      revision: services.currentConfigurationGeneration(infra),
      selection: services.readDesiredSelection(infra),
    });
  const reviewedBase =
    !initial?.pending && (action === "install" || action === "update") ? base() : null;
  const review =
    !initial?.pending && (action === "install" || action === "update")
      ? await reviewHostExtension(
          action === "install" && input.manifestUrl ? { manifestUrl: input.manifestUrl } : { id },
          true,
        )
      : undefined;
  mkdirSync(join(infra, "backups"), { recursive: true, mode: 0o700 });
  return services.withBackupStoreLock(
    infra,
    async () => {
      const all = services.extensionRecords(infra);
      if (all.some((r) => r.pending && r.id !== id))
        throw Error("Recover the pending extension first");
      const targets = [
        ...services.RELEASE_BUILT_IN_SERVICE_IDS,
        ...(!initial?.pending ? await registeredServiceIds() : initial.pending.runningBefore),
        ...all.flatMap((r) => [...serviceIds(r.next), ...serviceIds(r.previous)]),
        ...(review?.inspected.keys() ?? []),
      ];
      return withHostTargets({ kind: `extension.${action}`, targets }, async () => {
        signal.throwIfAborted();
        const refusal = openUpdateRefusal(infra, "extension change");
        if (refusal) throw Error(refusal);
        services.assertNoRestoreInProgress(infra);
        if ((await readBackupDatabaseState()).replayPending)
          throw Error("Finish restore replay before changing extensions");
        const old = services.readExtensionRecord(infra, id);
        if (
          (reviewedBase && base() !== reviewedBase) ||
          services.fingerprintJson(initial) !== services.fingerprintJson(old)
        )
          throw Error("Review the extension again");
        const pending = old?.pending;
        if (old && pending) {
          if (pending.action !== action && action !== "recover") {
            if (
              action !== "disable" ||
              pending.phase !== "published" ||
              !["install", "update", "enable"].includes(pending.action) ||
              pending.fence
            )
              throw Error("Recover the pending extension first");
          } else {
            const intent = { ...old, pending };
            if (pending.phase === "prepared") {
              await undo(infra, intent, signal);
              throw interrupted();
            }
            return finish(infra, intent, signal, true);
          }
        }
        try {
          await begin(input, old, review, signal);
        } catch (error) {
          const live = services.readExtensionRecord(infra, id);
          if (!live?.pending || hostEffectUnreported(error)) throw error;
          if (live.pending.phase === "prepared") {
            await undo(infra, { ...live, pending: live.pending }, signal);
            throw error;
          }
          throw Error(
            `Extension change incomplete. Recover or disable ${id} on this host.${live.pending.backup ? ` Backup: ${live.pending.backup.name}` : ""}`,
            { cause: error },
          );
        }
      });
    },
    signal,
  );
}
