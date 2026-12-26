import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { prepareExtensionBackup, recoverExtensionBackup } from "../commands/backup";
import { disableExtensionOffline } from "../commands/extensions-offline";
import { ctxFromRepo, listRunningServices, readBackupDatabaseState } from "./backup-common";
import { requireReviewedConfirmation } from "./extension-admin";
import {
  extensionComponents,
  type Intent,
  reviewedDecision,
  transaction,
} from "./extension-components";
import {
  HostExtensionError,
  planExtensionInstall,
  reconcileStableExtension,
  reviewHostExtension,
  sendHostExtension,
} from "./extension-host";
import {
  assertRecoveryBase,
  checkDependentRoots,
  ExtensionSelectionError,
  loadedRegistry,
  refreshConsumers,
  releaseSupersededFence,
  renderExtension,
  repairOwnedServices,
  restoreRuntime,
} from "./extension-runtime";
import { dormantSecret, type SettingInputs, stageHostValues } from "./extension-values";
import { hostEffectUnreported, registeredServiceIds, withHostTargets } from "./host-effect";
import { openUpdateRefusal } from "./open-update-guard";
import { repoPaths } from "./paths";
import { applyServiceSelection, selectedRootsForEdit } from "./service-selection";

type Change = { id: string } & (
  | ({
      action: "install" | "update";
      confirmation: string;
      manifestUrl?: string;
      skipService?: string[];
    } & SettingInputs)
  | { action: "enable" | "remove" | "recover" }
  | { action: "disable"; deselect?: string[]; offline?: boolean }
  | { action: "purge"; confirmed: boolean }
  | ({ action: "settings" } & SettingInputs)
);
type Review = Awaited<ReturnType<typeof reviewHostExtension>>;
const serviceIds = (decision?: services.ExtensionDecision | null) =>
  decision?.manifest.services?.map((s) => s.service) ?? [];
export class ExtensionChangeError extends Error {
  constructor(
    readonly operatorMessage: string,
    cause?: unknown,
  ) {
    super(operatorMessage + (cause instanceof Error ? ` ${cause.message}` : ""), { cause });
  }
}

function guidance(id: string, pending: Intent["pending"], error: unknown, undone = false) {
  const unknown = hostEffectUnreported(error);
  const disable =
    pending.phase === "published" && ["install", "update", "enable"].includes(pending.action);
  const instruction = unknown
    ? "Inspect the containers and run openmapx control resolve before recovery."
    : undone
      ? "Review and run the change again."
      : `Run openmapx ext recover ${id}${disable ? ` or openmapx ext disable ${id}` : ""}.`;
  const backup = pending.backup?.complete ? ` Backup: ${pending.backup.name}` : "";
  const detail = error instanceof ExtensionSelectionError ? ` ${error.message}` : "";
  const message =
    (undone ? "Extension preparation was undone." : "Extension change incomplete.") +
    detail +
    " " +
    instruction +
    backup;
  return Object.assign(new ExtensionChangeError(message, error), { isTerminated: unknown });
}
function stable(infra: string, next: services.ExtensionDecision) {
  services.writeExtensionRecord(infra, {
    version: 1,
    id: next.manifest.id,
    previous: null,
    next,
    pending: null,
  });
}
/** A failed start may already have sealed retained data with a newly generated key. */
function keepGenerated(infra: string, record: Intent, previous: services.ExtensionDecision) {
  if (!record.pending.revision || !["update", "install"].includes(record.pending.action))
    return previous;
  const prior = services.readExtensionValues(infra, previous, true);
  const added = services
    .readExtensionValues(infra, record.next)
    .flatMap((item) =>
      "sealed" in item &&
      record.next.manifest.config?.some((c) => c.key === item.key && c.generated) &&
      !prior.some((v) => v.key === item.key && "sealed" in v)
        ? [dormantSecret(record.next, item)]
        : [],
    );
  if (!added.length) return previous;
  const dormantGenerated = [...(previous.dormantGenerated ?? []), ...added.map((v) => v.key)];
  const settingsRef = transaction();
  services.writeExtensionValues(
    infra,
    previous.manifest,
    settingsRef,
    [...prior, ...added],
    dormantGenerated,
  );
  return { ...previous, settingsRef, dormantGenerated };
}
async function reconcile(infra: string, { next, id, pending }: Intent) {
  const deltas = pending.deltaRef
    ? services.readExtensionValues(infra, {
        ...next,
        settingsRef: pending.deltaRef,
        dormantGenerated: undefined,
      })
    : [];
  await sendHostExtension({
    action: "reconcile",
    target: { id, transactionId: next.transactionId, deltas },
  });
}
async function undo(infra: string, record: Intent, signal: AbortSignal) {
  const { id, previous, pending } = record;
  if (pending.revision) assertRecoveryBase(record);
  if (await recoverExtensionBackup(id)) {
    services.sweepExtensionValues(infra, id);
    return;
  }
  const store = extensionComponents(infra, signal);
  if (pending.revision) await store.removeContainers(record, true);
  const installing = pending.action === "install" || pending.action === "update";
  if (installing) {
    await store.settle(record, "rollback");
  }
  if (installing || pending.revision) await store.dropResources(record, true);
  await restoreRuntime(record, signal);
  if (installing) await store.settle(record, "release");
  if (previous) {
    stable(infra, keepGenerated(infra, record, previous));
    services.sweepExtensionValues(infra, id);
  } else {
    services.sweepExtensionValues(infra, id, pending.transactionId);
    services.deleteExtensionRecord(infra, id, pending.transactionId);
  }
}
async function finish(
  infra: string,
  record: Intent,
  signal: AbortSignal,
  replay: boolean,
  deselect?: string[],
  offline = false,
) {
  const { id, next, pending } = record;
  const store = extensionComponents(infra, signal);
  if (offline) {
    if (pending.action !== "disable" || next.state !== "disabled")
      throw Error("Expected an offline disable");
    store.verify(next);
    if (await disableExtensionOffline(id, pending.transactionId))
      throw Error("Offline disable failed");
    return;
  }
  if (pending.action === "purge") {
    store.verify(next);
    const admission = await sendHostExtension({
      action: "preflight",
      target: { id, operation: "purge", transactionId: pending.transactionId },
    });
    if (admission.outcome !== "admitted") throw Error("Purge was not admitted");
    if (admission.claims.length) {
      if (
        services.fingerprintJson(admission.claims) !== services.fingerprintJson(next.retainedClaims)
      )
        throw Error("Retained claims changed");
      await store.dropResources(record, false);
    }
    await reconcile(infra, record);
    services.sweepExtensionValues(infra, id, pending.transactionId);
    services.deleteExtensionRecord(infra, id, pending.transactionId);
    return;
  }
  if (pending.superseded && pending.fence && !pending.revision)
    await releaseSupersededFence(record);
  if (pending.fence) {
    // All child settlements and hardlinks precede the fence. Repeating them
    // while Data Manager is excluded can block the very recovery we need.
    store.verify(next);
    if (next.state === "enabled" && pending.action !== "settings")
      await sendHostExtension({
        action: "preflight",
        target: { id, operation: "resume", transactionId: pending.transactionId },
      });
    await repairOwnedServices(record, signal);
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
      if (!pending.revision)
        await services.withConfigurationGenerationWriter(
          infra,
          async () => {
            assertRecoveryBase(record);
            checkDependentRoots(record, await loadedRegistry(), true, deselect);
          },
          signal,
        );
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
  services.sweepExtensionValues(infra, id);
}

async function begin(
  input: Change,
  old: services.ExtensionRecord | null,
  review: Review | undefined,
  signal: AbortSignal,
) {
  const { id, action } = input;
  const { infraDir: infra } = repoPaths();
  if (action === "recover") {
    if (old) {
      await reconcileStableExtension(infra, old.next);
      services.sweepExtensionValues(infra, id);
    } else await sendHostExtension({ action: "preflight", target: { id, operation: "recover" } });
    return;
  }
  const prior = old?.next;
  const store = extensionComponents(infra, signal);
  const registry = await loadedRegistry();
  const revisionBefore = services.currentConfigurationGeneration(infra);
  if (!revisionBefore) throw new ExtensionChangeError("An applied configuration is required");
  const selectionBefore = services.readDesiredSelection(infra);
  selectedRootsForEdit();
  applyServiceSelection(registry);
  const priorChildren = prior
    ? store.verify(
        action === "disable" || action === "remove" ? { ...prior, state: "disabled" } : prior,
      )
    : undefined;
  let next: services.ExtensionDecision;
  let installPlan: ReturnType<typeof planExtensionInstall> | undefined;
  if (action === "install" || action === "update") {
    if (action === "install" && review?.resolved.installedVersion)
      throw new ExtensionChangeError(
        `This extension is already installed. Run openmapx ext preview ${id}, then openmapx ext update ${id}.`,
      );
    if (
      !review ||
      review.resolved.manifest.id !== id ||
      (action === "install"
        ? review.resolved.installedVersion !== null || (prior && prior.state !== "retained")
        : !prior ||
          prior.state === "retained" ||
          prior.manifest.version !== review.resolved.installedVersion)
    )
      throw new ExtensionChangeError("The reviewed extension changed");
    if (action === "install")
      installPlan = planExtensionInstall(
        review,
        registry.list(),
        selectionBefore.roots,
        input.skipService,
      );
    requireReviewedConfirmation(installPlan?.preview ?? review.preview, input.confirmation);
    next = reviewedDecision(review);
    // Reinstall can omit old components. Their names stay reserved until
    // purge, including for standalone installs that never consult SQL.
    if (prior?.retainedClaims) next.retainedClaims = prior.retainedClaims;
  } else {
    if (!prior) {
      // Only the API can tell an unknown ID from an installation without host records.
      if (action !== "disable" || !input.offline)
        await sendHostExtension({ action: "preflight", target: { id, operation: action } });
      throw new ExtensionChangeError(
        "This host has no record of this extension. Check the ID. Nothing was changed.",
      );
    }
    if ((prior.state === "retained") !== (action === "purge"))
      throw new ExtensionChangeError("Extension state does not allow this operation");
    if (action === "purge" && !input.confirmed)
      throw Error("Confirm permanent removal of extension data");
    const result =
      action === "disable" && input.offline
        ? { outcome: "admitted" as const, claims: [] }
        : await sendHostExtension({
            action: "preflight",
            target: {
              id,
              operation: action,
              ...(old?.pending ? { transactionId: old.pending.transactionId } : {}),
            },
          }).catch((error: unknown) => {
            if (!(error instanceof HostExtensionError) || error.reason !== "not-installed")
              throw error;
            throw new ExtensionChangeError(
              `The database has no entry for this extension, but this host has its record. Run openmapx ext recover ${id} to restore the entry, then repeat the command. Nothing was changed.`,
            );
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
  const runningBefore = [...(await listRunningServices(ctxFromRepo()))];
  const addedRoots =
    installPlan?.addedRoots ??
    (next.manifest.services ?? [])
      .filter((s) => !s.optional && !selectionBefore.roots.includes(s.service))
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

      addedRoots,
      resourcesBefore: await store.baseline(id, review),
      roles: review?.preview.databaseRoles.map((r) => r.name) ?? [],
    },
  };
  // Both teardown and a disable superseding a denied activation need a
  // settled consumer image. A missing pin is repairable before publication.
  if (action !== "purge" && (prior?.manifest.services?.length || next.manifest.services?.length)) {
    const baseline = old?.pending?.revisionBefore ?? revisionBefore;
    const images = services.readGenerationImageIds(infra, baseline);
    if (
      Object.keys(services.PLATFORM_CAPABILITY_CONSUMERS).some(
        (consumer) =>
          (runningBefore.includes(consumer) || old?.pending?.consumers?.includes(consumer)) &&
          !images[consumer],
      )
    )
      throw new ExtensionChangeError(
        "Render the missing consumer image before changing the extension",
      );
  }
  if (action === "purge")
    record.pending.resourcesBefore.purgeInventory = await store.purgeInventory(next);
  if (action === "remove") next.retainedVolumes = record.pending.resourcesBefore.volumes;
  if (old?.pending) {
    record.previous = old.previous;
    record.pending.superseded = old.next.transactionId;
    record.pending.deltaRef = old.pending.deltaRef;
    record.pending.backup = old.pending.backup;
    record.pending.consumerBaseline = old.pending.revisionBefore;
    record.pending.supersededConsumers = old.pending.consumers;
    record.pending.fence = old.pending.fence;
  }
  const publishIntent = () =>
    services.withConfigurationGenerationWriter(
      infra,
      async () => {
        assertRecoveryBase(record);
        if (!old?.pending && (action === "disable" || action === "remove"))
          checkDependentRoots(record, registry, false);
        services.writeExtensionRecord(infra, record);
      },
      signal,
    );
  if (action === "disable" || action === "remove" || action === "purge") {
    record.pending.phase = "published";
    await publishIntent();
  } else {
    if (action === "install" || action === "update" || action === "settings")
      await stageHostValues(
        infra,
        record,
        input,
        review?.inspected ?? new Map(registry.list().map((s) => [s.manifest.id, s])),
        review?.schemas ?? priorChildren?.schemas,
        installPlan?.enabledIds,
      );
    if (action === "update")
      await prepareExtensionBackup(
        record,
        registry,
        Array.from(review?.inspected.values() ?? [], ({ manifest }) => manifest),
        publishIntent,
      );
    else await publishIntent();
    if (review) {
      await store.publish(record);
      await store.provision(id);
    }
    await renderExtension(record, signal);
    record.pending.phase = "published";
    services.writeExtensionRecord(infra, record);
  }
  await finish(infra, record, signal, false, undefined, action === "disable" && input.offline);
}

/** All host changes share the store lock with instance backups and the service leases with convergence. */
export async function executeExtensionChange(
  input: Change,
  signal = AbortSignal.timeout(2 * 3600_000),
) {
  const { infraDir: infra } = repoPaths();
  const { id, action } = input;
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
        )
      : undefined;
  mkdirSync(join(infra, "backups"), { recursive: true, mode: 0o700 });
  return services.withBackupStoreLock(
    infra,
    async () => {
      const all = services.extensionRecords(infra);
      if (all.some((r) => r.pending && r.id !== id))
        throw new ExtensionChangeError("Recover the pending extension first");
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
          throw new ExtensionChangeError("Finish restore replay before changing extensions");
        const old = services.readExtensionRecord(infra, id);
        if (
          (reviewedBase && base() !== reviewedBase) ||
          services.fingerprintJson(initial) !== services.fingerprintJson(old)
        )
          throw new ExtensionChangeError("Review the extension again");
        const pending = old?.pending;
        const offline = action === "disable" && input.offline;
        if (offline && input.deselect?.length)
          throw new ExtensionSelectionError("Deselect blocking roots online.");
        const deselect = action === "disable" ? input.deselect : undefined;
        if (
          deselect?.length &&
          (!pending ||
            !["disable", "remove"].includes(pending.action) ||
            pending.phase !== "published" ||
            pending.revision ||
            old?.next.state !== "disabled")
        )
          throw new ExtensionSelectionError(
            "Use --deselect only to resolve a pending disable or removal.",
          );
        const replay =
          old && pending && (pending.action === action || action === "recover" || deselect?.length);
        if (
          pending &&
          !replay &&
          (action !== "disable" ||
            pending.phase !== "published" ||
            !["install", "update", "enable"].includes(pending.action))
        )
          throw new ExtensionChangeError("Recover the pending extension first");
        try {
          if (replay) {
            if (pending.phase === "published")
              return await finish(infra, { ...old, pending }, signal, true, deselect, offline);
            await undo(infra, { ...old, pending }, signal);
            throw guidance(id, pending, undefined, true);
          }
          await begin(input, old, review, signal);
        } catch (error) {
          const live = services.readExtensionRecord(infra, id);
          if (!live?.pending) throw error;
          if (!replay && live.pending.phase === "prepared" && !hostEffectUnreported(error)) {
            try {
              await undo(infra, { ...live, pending: live.pending }, signal);
            } catch (failure) {
              throw guidance(id, live.pending, failure);
            }
            throw guidance(id, live.pending, error, true);
          }
          throw guidance(id, live.pending, error);
        }
      });
    },
    signal,
  );
}
