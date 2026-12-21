/** Fixed Full Update admission and verified prerequisite source. No public input
 * can substitute for the original planned CLI or a DM terminal witness. */
import { dirname } from "node:path";
import { canonicalJson } from "../ops/canonical-json";
import type { ExecutionRef } from "../ops/execution-ref";
import {
  currentConfigurationGeneration,
  readAppliedPlatformConfiguration,
} from "../services/configuration-generation";
import {
  environmentDifference,
  readGenerationSelectedRoots,
  readGenerationUpdateFacts,
} from "../services/configuration-generation-readers";
import type { DataManagerTransport } from "../services/data-manager/transport";
import { selectDataUpdateSteps } from "../services/data-update-plan";
import { resolvePlatformConfiguration } from "../services/platform-configuration";
import { controlDigest } from "./control-records";
import { readDataManagerTerminal } from "./data-manager-terminal";
import {
  createDataUpdatePlan,
  type DataUpdatePlan,
  type HostDataCommand,
  readDataUpdatePlan,
  readDataWorkflowProgress,
} from "./data-update-records";
import { dataUpdateHostDefaults, dataUpdateSourcesDigest } from "./data-update-sources";
import { type ExecutionHandle, lookupControlChildPhase } from "./execution-record";

export { readDataUpdatePlan, retainDataUpdatePlan } from "./data-update-records";

export function previewDataUpdate(
  infraDir: string,
  request: { region?: string; countries?: readonly string[] },
) {
  const revisionId = currentConfigurationGeneration(infraDir);
  if (!revisionId) throw Error("Full Update requires an applied configuration");
  const facts = readGenerationUpdateFacts(infraDir, revisionId);
  if (!facts) throw Error("Apply the configuration again before updating data");
  const selected = selectDataUpdateSteps(facts, request);
  if (selected.steps.length && environmentDifference(infraDir, revisionId).changed)
    throw Error("Apply the changed deployment environment before updating data");
  const roots = readGenerationSelectedRoots(infraDir, revisionId);
  if (currentConfigurationGeneration(infraDir) !== revisionId)
    throw Error("Configuration changed during preview");
  return {
    revisionId,
    roots,
    ...selected,
    linkStreets: !!facts.streetConsumer && selected.region === facts.region,
    basemap: facts.basemap,
    enabled: facts.enabled,
  };
}

export function planDataUpdate(options: {
  infraDir: string;
  parent: ExecutionRef;
  operation: Extract<HostDataCommand, { kind: "data.update" }>;
  serviceIds: readonly string[];
}): DataUpdatePlan {
  const operation = options.operation;
  const sourceBefore = dataUpdateSourcesDigest(options.infraDir);
  const { revisionId, steps, builds, region, countries } = previewDataUpdate(options.infraDir, {
    region: operation.regionId,
    countries: operation.countryCodes,
  });
  if (
    !operation.selection ||
    controlDigest({ revisionId, steps, builds }) !== controlDigest(operation.selection)
  )
    throw Error("Full Update selection changed");
  const defaults = dataUpdateHostDefaults(options.infraDir);
  const saved = readAppliedPlatformConfiguration(options.infraDir);
  const platform = resolvePlatformConfiguration({
    saved,
    env: { DOMAIN: defaults.domain, OPENMAPX_REGION: defaults.region },
  }).values;
  const sourcesDigest = dataUpdateSourcesDigest(options.infraDir);
  if (revisionId !== currentConfigurationGeneration(options.infraDir))
    throw Error("Full Update configuration changed during admission");
  if (sourceBefore !== sourcesDigest) throw Error("Full Update source changed during admission");
  return createDataUpdatePlan({
    parent: options.parent,
    operation: options.operation,
    domain: platform.domain,
    region: region ?? "",
    countries,
    revisionId,
    sourcesDigest,
    serviceIds: options.serviceIds,
  });
}
export function assertDataUpdateSources(authority: ExecutionHandle) {
  const s = authority,
    plan = readDataUpdatePlan(authority),
    infraDir = dirname(s.installation.dataRoot);
  if (
    currentConfigurationGeneration(infraDir) !== plan.revisionId ||
    dataUpdateSourcesDigest(infraDir) !== plan.sourcesDigest
  )
    throw Error("Full Update configuration sources changed");
  return plan;
}

/** Target acquisition observes only its original data-phase owner and its selected
 * recorded, physically settled DM children. No progress object is authority. */
export async function verifyDataUpdatePrerequisites(
  handle: ExecutionHandle,
  transport: DataManagerTransport | undefined,
  signal?: AbortSignal,
) {
  if (handle.kind !== "data.update" || handle.installation.fixedChildId)
    throw Error("Original Full Update root required");
  const plan = assertDataUpdateSources(handle);
  const receipt = readDataWorkflowProgress(handle);
  if (
    receipt.phase !== "build" ||
    receipt.children.length !== plan.dataChildren.length ||
    receipt.children.some((c) => c.status !== "succeeded")
  )
    throw Error("Full Update data checkpoint missing");
  if (!transport) throw Error("Full Update prerequisites are read from data-manager");
  for (const [index, slot] of plan.dataChildren.entries()) {
    const bound = await lookupControlChildPhase(handle, slot);
    if (!bound) throw Error("Full Update prerequisite missing");
    const child = receipt.children[index],
      terminal = await readDataManagerTerminal(bound.execution, transport, signal);
    if (
      !child ||
      child.step !== slot.phase ||
      child.operationKey !== bound.execution.operationKey ||
      child.jobId !== bound.execution.executionId ||
      child.fingerprint !== bound.execution.fingerprint ||
      child.deadlineAt !== bound.execution.deadlineAt ||
      terminal.deadlineAt !== bound.execution.deadlineAt ||
      terminal.kind !== slot.kind ||
      terminal.result?.kind !== slot.kind ||
      (slot.phase === "osm" &&
        (terminal.result?.kind !== "download-osm" || terminal.result.region !== plan.region)) ||
      (slot.phase === "transit" &&
        (terminal.result?.kind !== "transit-sync" ||
          terminal.result.finalStatus !== "succeeded" ||
          canonicalJson(terminal.result.countries.map((c) => c.toUpperCase()).sort()) !==
            canonicalJson([...plan.countries].sort()))) ||
      terminal.status !== "succeeded" ||
      terminal.publication !== "committed"
    )
      throw Error("Full Update prerequisite did not complete");
  }
  return receipt;
}
