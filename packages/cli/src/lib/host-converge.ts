/**
 * `openmapx system converge`: on the host, without the API, an administrator
 * session or the operations agent, recreates the services whose containers
 * drifted from the applied configuration generation. Nothing is rendered or
 * committed: the applied generation is the only source.
 *
 * 1. Refused in the operations agent, while an update is open or its records
 *    cannot be read, and without an applied generation that verifies.
 * 2. Under a host lease on every registered service, which keeps updates,
 *    restores, configuration maintenances, leased data jobs and other host
 *    effects out, the open update and the applied generation are read again,
 *    then each container's drift from that generation (`serviceDrift`) and
 *    what a converge does with it (`convergeTargets`). A drifted service is
 *    recreated from a running container, or, unless protected or the
 *    coordinator, from a restarting or created one. A missing, stopped or
 *    paused service stays as the operator left it, and data-manager waits for
 *    a later converge while others drift. A protected service is never moved
 *    to another image here: updates do that. Every image a recreate uses must
 *    already be on the host; nothing is pulled.
 * 3. The applied generation's data links, when anything is recreated or the
 *    newest update still owes them, through data-manager under the lease and
 *    before any recreate, as a configuration maintenance applies them.
 * 4. One service at a time, in the order an update replaces them, with
 *    `--no-deps` so that no stopped dependency starts, each waited for until
 *    healthy. Before each, no stop was asked, the lease still covers a whole
 *    recreate and the same generation is still applied. It stops at the first
 *    service that fails. The drift is then read again: every recreated service
 *    must match the generation.
 *
 * A known failure releases the lease. An outcome Docker did not report keeps
 * it for `openmapx control resolve`, as a converge killed meanwhile does.
 * Running the converge again continues from what it reads then.
 */
import { dirname } from "node:path";
import {
  AnchoredDirectory,
  controlPrivateRoot,
  MAINTENANCE_NAMESPACE,
  maintenanceFileName,
  parseMaintenanceFile,
} from "@openmapx/core/build-artifacts";
import { type MaintenanceRecord, opsExecutionBudget, releaseLinksOwed } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { stackContainers } from "../release-helper/plan";
import { helperDocker, inspectListedContainers } from "../release-helper/render";
import { RELEASE_HEALTH_WAIT_MS } from "../release-helper/replace";
import { runsInAgent } from "./agent-integrations";
import { appendControlAudit } from "./control-audit";
import { applyGeneratedHardlinks } from "./hardlinks";
import {
  currentHostLease,
  HostTargetsBusyError,
  hostEffectUnreported,
  registeredServiceIds,
  SERVICE_LEASE_BUDGET_MS,
  withHostTargets,
} from "./host-effect";
import { openUpdateRefusal } from "./open-update-guard";

/** The kind of a converge's host lease, which `control status` shows and `control resolve` ends. */
export const HOST_CONVERGE_LEASE_KIND = "system.converge";
/** What a recreate needs besides its health wait: the Compose call and the container reads. */
const RECREATE_MARGIN_MS = 4 * 60_000;
const POLL_MS = 2_000;
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const COORDINATOR: string = services.CORE_SERVICE_ID.dataManager;
const PROTECTED: readonly string[] = services.PROTECTED_CONFIGURATION_SERVICE_IDS;

/** A stack container and its Docker state, as the converge reads them. */
export interface ConvergeContainer extends services.DriftContainer {
  /** `running`, `restarting`, `created`, `stopped` (exited or dead) or `paused`; null when not known. */
  state: string | null;
}

/** The host converge's reasons, the core's and one of its own: a protected service whose image would change. */
export type HostConvergeNoteReason = services.ConvergeNoteReason | "protected-image";
export interface HostConvergeNote {
  id: string;
  reason: HostConvergeNoteReason;
}

/** Whether the newest update still owes its data links to a converge. */
export type OwedLinks =
  | { owed: false }
  | { owed: true; updateId: string }
  | { owed: "unread"; updateId: string | null; reason: string };

/** A service's recreate failed in a way Docker reported; the converge stops there. */
export class ConvergeServiceFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConvergeServiceFailure";
  }
}

/** A stop was asked after the service's recreate and before its health was verified. */
export class ConvergeStopped extends Error {
  constructor() {
    super("The converge was stopped");
    this.name = "ConvergeStopped";
  }
}

/** A refusal before any effect; the message says why and what to do. */
class ConvergeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConvergeRefused";
  }
}

/** What the host converge does outside its own logic; tests pass their own. */
export interface HostConvergeDeps {
  inAgent(): boolean;
  /** Why the converge may not run because of an update, or null. */
  openUpdate(infraDir: string): string | null;
  /** Every registered service: the lease's targets. */
  serviceIds(): Promise<string[]>;
  /** The stack's service containers with their Docker states. */
  inventory(infraDir: string): Promise<ConvergeContainer[]>;
  /** Each container's drift from the committed generation `revisionId`; a service whose drift cannot be read has no entry. */
  drift(
    infraDir: string,
    revisionId: string,
    containers: readonly ConvergeContainer[],
  ): Promise<Readonly<Record<string, services.ServiceDrift>>>;
  /** The id of the image `reference` names on the host; null when the host does not have it. */
  imageIdOf(reference: string): Promise<string | null>;
  /**
   * Recreates `serviceId` from the generation `revisionId` and waits until
   * Docker reports it healthy. Throws {@link ConvergeServiceFailure} for a
   * failure Docker reported, {@link ConvergeStopped} for a stop asked during
   * its health wait; any other error leaves its outcome unknown.
   */
  recreate(input: {
    infraDir: string;
    revisionId: string;
    serviceId: string;
    signal: AbortSignal;
  }): Promise<void>;
  linksOwed(infraDir: string): OwedLinks;
  /** Applies the applied generation's data links under the held lease. */
  applyLinks(
    rootDir: string,
    expectedRevisionId: string,
  ): Promise<{ applied: boolean; linked: number; skipped: number; pruned: number }>;
  audit(infraDir: string, entry: Record<string, unknown>): void;
  print(line: string): void;
  error(line: string): void;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const withoutStop = (text: string) => text.replace(/\.$/, "");

/** Docker's own reason for a failed call, briefly. */
function dockerReason(error: unknown): string {
  const stderr = (error as { stderr?: unknown })?.stderr;
  const text = typeof stderr === "string" && stderr.trim() ? stderr.trim() : messageOf(error);
  return text.split("\n").slice(-3).join(" ").slice(0, 500);
}

/** A Docker state as `convergeTargets` reads it; null for a state it does not know. */
export function convergeState(status: unknown): string | null {
  if (status === "exited" || status === "dead") return "stopped";
  return typeof status === "string" &&
    ["running", "restarting", "created", "paused"].includes(status)
    ? status
    : null;
}

/** The stack's service containers, as `serviceDrift` compares them, with their states. */
async function stackInventory(infraDir: string): Promise<ConvergeContainer[]> {
  const containers = await stackContainers(infraDir);
  const ids = containers.flatMap((value) => (value.containerId ? [value.containerId] : []));
  const states = new Map<string, string | null>();
  if (ids.length > 0)
    for (const line of await inspectListedContainers(
      ids,
      '{"id":{{json .Id}},"status":{{json .State.Status}}}',
    )) {
      const value = JSON.parse(line) as { id?: unknown; status?: unknown };
      if (typeof value.id === "string") states.set(value.id, convergeState(value.status));
    }
  // A container removed between the two reads has no state: it is left alone.
  return containers.map((value) => ({
    ...value,
    state: value.containerId ? (states.get(value.containerId) ?? null) : null,
  }));
}

/** The service's one container in the stack; throws when there is none or more. */
async function serviceContainer(serviceId: string): Promise<string> {
  const ids = (
    await helperDocker([
      "container",
      "ls",
      "--all",
      "--no-trunc",
      "--quiet",
      ...[
        `label=com.docker.compose.project=${services.STACK_PROJECT}`,
        `label=com.docker.compose.service=${serviceId}`,
        "label=com.docker.compose.oneoff=False",
      ].flatMap((filter) => ["--filter", filter]),
    ])
  )
    .split(/\s+/)
    .filter(Boolean);
  const [id] = ids;
  if (ids.length !== 1 || !id || !CONTAINER_ID.test(id))
    throw new ConvergeServiceFailure(
      ids.length === 0
        ? "it has no container after its recreate"
        : "its containers cannot be told apart",
    );
  return id;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Recreates one service from the generation's compose file as the release
 * helper's replacement window does, and waits up to
 * `RELEASE_HEALTH_WAIT_MS` while Docker reports its healthcheck as starting.
 * `--no-deps` starts no dependency the operator stopped; `--pull never` uses
 * the images the converge found on the host.
 */
async function recreateService(input: {
  infraDir: string;
  revisionId: string;
  serviceId: string;
  signal: AbortSignal;
}): Promise<void> {
  const { infraDir, serviceId, signal } = input;
  const composePath = services.configurationGenerationComposeFile(infraDir, input.revisionId);
  try {
    await helperDocker([
      ...services.stackComposeArgs({ infraDir, composePath }),
      "up",
      "-d",
      "--force-recreate",
      "--no-deps",
      "--pull",
      "never",
      serviceId,
    ]);
  } catch (error) {
    if (hostEffectUnreported(error)) throw error;
    throw new ConvergeServiceFailure(
      `docker compose could not recreate it: ${dockerReason(error)}`,
    );
  }
  await waitForRecreatedService(serviceId, signal);
}

export async function waitForRecreatedService(serviceId: string, signal: AbortSignal) {
  const containerId = await serviceContainer(serviceId);
  const until = Date.now() + RELEASE_HEALTH_WAIT_MS;
  for (;;) {
    let state: { id?: unknown; status?: unknown; health?: unknown };
    try {
      state = JSON.parse(
        (
          await helperDocker([
            "container",
            "inspect",
            "--format",
            '{"id":{{json .Id}},"status":{{json .State.Status}},"health":{{with index .State "Health"}}{{json .Status}}{{else}}null{{end}}}',
            containerId,
          ])
        ).trim(),
      );
    } catch (error) {
      if (hostEffectUnreported(error)) throw error;
      throw new ConvergeServiceFailure(`its container could not be read: ${dockerReason(error)}`);
    }
    if (state.id !== containerId)
      throw new ConvergeServiceFailure("Docker reported another container");
    if (state.status !== "running")
      throw new ConvergeServiceFailure(`it is ${String(state.status)}`);
    if (state.health === null || state.health === "healthy") return;
    if (state.health !== "starting")
      throw new ConvergeServiceFailure(`it is ${String(state.health)}`);
    const left = until - Date.now();
    if (left <= 0)
      throw new ConvergeServiceFailure(
        `it did not become healthy within ${RELEASE_HEALTH_WAIT_MS / 1000} s`,
      );
    await sleep(Math.min(POLL_MS, left), signal);
    if (signal.aborted) throw new ConvergeStopped();
  }
}

async function localImageId(reference: string): Promise<string | null> {
  try {
    const id = (await helperDocker(["image", "inspect", "--format", "{{.Id}}", reference])).trim();
    if (!IMAGE_ID.test(id)) throw new Error(`Docker reported no image id for ${reference}`);
    return id;
  } catch (error) {
    if (/no such image/i.test(dockerReason(error))) return null;
    throw error;
  }
}

/**
 * The agent's record of a maintenance, read only, with the agent's anchored,
 * no-follow I/O as `control resolve` reads it; undefined when there is none.
 */
function readMaintenanceRecord(
  infraDir: string,
  maintenanceId: string,
): Pick<MaintenanceRecord, "state" | "release"> | undefined {
  try {
    const root = new AnchoredDirectory(controlPrivateRoot(infraDir, "ops-agent"));
    try {
      const directory = root.directory(MAINTENANCE_NAMESPACE, false, true);
      try {
        return parseMaintenanceFile(
          JSON.parse(directory.read(maintenanceFileName(maintenanceId), 131072).toString("utf8")),
          maintenanceId,
        ).record;
      } finally {
        directory.close();
      }
    } finally {
      root.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Whether the newest update still owes its data links to a converge, as the
 * agent's converge decides it (`releaseLinksOwed`): recorded `failed`, or none
 * recorded on a partial or unknown release a host finish then committed. An
 * update `update apply` started has no maintenance and applies its own. When
 * the maintenance's record is missing or unreadable after a committed update,
 * it cannot be told.
 */
export function owedDataLinks(
  infraDir: string,
  readRecord: (
    infraDir: string,
    maintenanceId: string,
  ) => Pick<MaintenanceRecord, "state" | "release"> | undefined = readMaintenanceRecord,
): OwedLinks {
  let update: ReturnType<typeof services.listReleaseUpdates>[number] | undefined;
  try {
    update = services.listReleaseUpdates(infraDir)[0];
  } catch (error) {
    return { owed: "unread", updateId: null, reason: messageOf(error) };
  }
  if (!update || update.maintenanceId === null) return { owed: false };
  const { updateId, maintenanceId } = update;
  try {
    const progress = services.readReleaseProgress(infraDir, updateId);
    const newest = services.newestReleaseAttempt(infraDir, updateId);
    const committed =
      progress !== null &&
      progress.attemptId === newest?.attemptId &&
      progress.outcome === "committed";
    let record: Pick<MaintenanceRecord, "state" | "release"> | undefined;
    try {
      record = readRecord(infraDir, maintenanceId);
    } catch (error) {
      return committed ? { owed: "unread", updateId, reason: messageOf(error) } : { owed: false };
    }
    if (record === undefined)
      return committed
        ? {
            owed: "unread",
            updateId,
            reason: `the operations agent has no record of its maintenance ${maintenanceId}`,
          }
        : { owed: false };
    const finishedByHost =
      committed && newest?.launchedBy === "host-cli" && newest.mode !== "apply";
    return releaseLinksOwed(record, finishedByHost) ? { owed: true, updateId } : { owed: false };
  } catch (error) {
    return { owed: "unread", updateId, reason: messageOf(error) };
  }
}

export const hostConvergeEffects: HostConvergeDeps = {
  inAgent: runsInAgent,
  openUpdate: (infraDir) => openUpdateRefusal(infraDir, "system converge"),
  serviceIds: registeredServiceIds,
  inventory: stackInventory,
  drift: (infraDir, revisionId, containers) =>
    services.serviceDrift(infraDir, containers, {
      revisionId,
      readHashes: services.composeConfigHashReader(helperDocker),
    }),
  imageIdOf: localImageId,
  recreate: recreateService,
  linksOwed: (infraDir) => owedDataLinks(infraDir),
  applyLinks: (rootDir, expectedRevisionId) =>
    applyGeneratedHardlinks({ rootDir, expectedRevisionId, prune: true, requirePlan: true }),
  audit: appendControlAudit,
  print: (line) => console.log(line),
  error: (line) => console.error(line),
};

/** The applied generation, verified as the configuration reader verifies it; refuses without one. */
function appliedGeneration(infraDir: string): string {
  let revisionId: string | null;
  try {
    revisionId = services.currentConfigurationGeneration(infraDir);
    if (revisionId) services.configurationGenerationComposeFile(infraDir, revisionId);
  } catch (error) {
    throw new ConvergeRefused(
      `The applied configuration cannot be verified, so nothing was recreated: ${messageOf(error)}`,
    );
  }
  if (!revisionId)
    throw new ConvergeRefused(
      "No configuration is applied on this host yet, so there is nothing to converge to. Start the instance with openmapx compose up first.",
    );
  return revisionId;
}

/** Whether `revisionId` is still the applied generation; an unreadable pointer counts as changed. */
function stillApplied(infraDir: string, revisionId: string): boolean {
  try {
    return services.currentConfigurationGeneration(infraDir) === revisionId;
  } catch {
    return false;
  }
}

function noteText(note: HostConvergeNote): string {
  return note.reason === "protected-image"
    ? "not recreated, because its image would change; a protected service changes its image only through openmapx update"
    : services.convergeNoteText(note.reason);
}

/** What the converge does: the services it recreates, in order, and those it does not. */
interface ConvergePlan {
  recreate: string[];
  targets: Map<string, { containerId: string; state: string; reference: string; imageId: string }>;
  deferred: HostConvergeNote[];
  leftAlone: HostConvergeNote[];
}

/**
 * Reads the drift under the lease and decides, by `convergeTargets`, what to
 * recreate. A protected service whose recreate would change its image is left
 * alone; data-manager is deferred only while another service it recreates
 * drifts. Refuses, naming it, when a recreate's image is not on the host.
 */
async function planConverge(
  infraDir: string,
  revisionId: string,
  registered: readonly string[],
  deps: HostConvergeDeps,
): Promise<ConvergePlan> {
  const known = new Set(registered);
  let drift: Readonly<Record<string, services.ServiceDrift>>;
  let own: ConvergeContainer[];
  try {
    // Inventory rejects foreign containers before drift is calculated.
    // Only services this installation still registers are eligible.
    own = (await deps.inventory(infraDir)).filter((value) => known.has(value.serviceId));
    drift = await deps.drift(infraDir, revisionId, own);
  } catch (error) {
    throw new ConvergeRefused(
      `The containers' drift from the applied configuration could not be read, so nothing was recreated: ${messageOf(error)}`,
    );
  }
  const covered = [
    ...new Set([
      ...Object.keys(drift),
      ...own.filter((value) => value.containerId).map((value) => value.serviceId),
    ]),
  ];
  const states = Object.fromEntries(
    own.flatMap((value) => (value.state ? [[value.serviceId, value.state] as const] : [])),
  );
  const targets = services.convergeTargets(covered, drift, states);
  const leftAlone: HostConvergeNote[] = [...targets.leftAlone];
  // Compose's `config --images <service>` can also list dependency images.
  // Read each service's own image from the same immutable generation.
  const definitions = services.readGenerationServiceVolumes(infraDir, revisionId);
  const planned: ConvergePlan["targets"] = new Map();
  for (const id of [...targets.converge, ...targets.deferred.map((note) => note.id)].sort()) {
    const matches = own.filter((value) => value.serviceId === id);
    const [running] = matches;
    if (matches.length !== 1 || !running?.containerId || !running.state)
      throw new ConvergeRefused(
        `Cannot identify a single container for ${id}. No services were recreated.`,
      );
    const reference = definitions[id]?.image;
    if (!reference || /\s/.test(reference) || reference.length > 512)
      throw new ConvergeRefused(`The applied configuration names no single image for ${id}.`);
    let imageId: string | null;
    try {
      imageId = await deps.imageIdOf(reference);
    } catch (error) {
      throw new ConvergeRefused(
        `The image the applied configuration gives ${id} could not be read, so nothing was recreated: ${messageOf(error)}`,
      );
    }
    if (imageId === null)
      throw new ConvergeRefused(
        `The image ${reference} of ${id}, which the applied configuration names, is not on this host, so nothing was recreated. Pull it with docker pull ${reference}, then run openmapx system converge again.`,
      );
    // A protected service changes images only in an update.
    if (PROTECTED.includes(id) && imageId !== running.imageId)
      leftAlone.push({ id, reason: "protected-image" });
    else
      planned.set(id, {
        containerId: running.containerId,
        state: running.state,
        reference,
        imageId,
      });
  }
  // The core's coordinator rule, applied to what is left to recreate.
  const eligible = [...planned.keys()];
  const defer = eligible.includes(COORDINATOR) && eligible.length > 1;
  const recreate = eligible.filter((id) => !defer || id !== COORDINATOR);
  return {
    targets: planned,
    recreate: recreate.length > 0 ? services.selfUpdateServiceOrder(recreate) : [],
    deferred: defer ? [{ id: COORDINATOR, reason: "coordinator" }] : [],
    leftAlone: leftAlone.sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/** How a converge under its lease ended. */
interface ConvergeRun {
  /** `unknown` keeps the lease held for `openmapx control resolve`. */
  outcome: "committed" | "contained" | "unknown";
  plan: ConvergePlan;
  /** Whether its audit entry was written, before any effect. */
  audited: boolean;
  recreated: string[];
  /** Why it did not complete, with what to do; null when it did. */
  failure: string | null;
  failed?: { serviceId: string; message: string };
  /** What Docker did not report. */
  unknown?: { serviceId: string | null; error: string };
}

function linkLines(owed: OwedLinks, applied: Awaited<ReturnType<HostConvergeDeps["applyLinks"]>>) {
  const lines = [
    applied.applied
      ? `Applied data links for the current configuration: ${applied.linked} linked, ${applied.skipped} already linked, ${applied.pruned} stale file${applied.pruned === 1 ? "" : "s"} pruned.`
      : "The applied configuration's data links needed no change.",
  ];
  if (owed.owed === "unread")
    lines.push(
      `Whether ${owed.updateId ? `update ${owed.updateId}` : "the newest update"} still owed its data links could not be read (${withoutStop(owed.reason)}); the applied configuration's data links were applied regardless.`,
    );
  return lines;
}

async function convergeUnderLease(
  input: { infraDir: string; revisionId: string; registered: string[]; signal: AbortSignal },
  deps: HostConvergeDeps,
  held: { operationKey: string; deadlineAt: number },
): Promise<ConvergeRun> {
  const { infraDir, revisionId, signal } = input;
  services.stableExtensionRecords(infraDir);
  const rootDir = dirname(dirname(infraDir));
  // An update or a configuration change may have taken place before the lease.
  const open = deps.openUpdate(infraDir);
  if (open) throw new ConvergeRefused(open);
  if (!stillApplied(infraDir, revisionId))
    throw new ConvergeRefused(
      "The applied configuration changed before the converge started, so nothing was recreated. Run openmapx system converge again.",
    );
  const plan = await planConverge(infraDir, revisionId, input.registered, deps);
  const owed = deps.linksOwed(infraDir);
  const run: ConvergeRun = {
    outcome: "committed",
    plan,
    audited: false,
    recreated: [],
    failure: null,
  };
  if (plan.recreate.length === 0 && owed.owed === false) return run;
  try {
    deps.audit(infraDir, {
      action: "system.converge",
      operationKey: held.operationKey,
      revisionId,
      recreate: plan.recreate,
      deferred: plan.deferred,
      leftAlone: plan.leftAlone,
      links: owed.owed === true ? "owed" : owed.owed === "unread" ? "unread" : "not-owed",
    });
  } catch (error) {
    throw new ConvergeRefused(
      `The host audit file could not be written, so nothing was recreated: ${messageOf(error)}`,
    );
  }
  run.audited = true;
  const contained = (failure: string): ConvergeRun => ({ ...run, outcome: "contained", failure });
  const unknown = (serviceId: string | null, error: unknown): ConvergeRun => ({
    ...run,
    outcome: "unknown",
    failure: withoutStop(messageOf(error)),
    unknown: { serviceId, error: messageOf(error) },
  });
  if (signal.aborted)
    return contained("Stopped before applying data links. No services were recreated.");
  if (held.deadlineAt - Date.now() < opsExecutionBudget("generation-link").processMs)
    return contained(
      "The converge's lease ends before the data links can be verified. Run openmapx system converge again.",
    );
  if (!stillApplied(infraDir, revisionId))
    return contained(
      "The applied configuration changed during planning. Run openmapx system converge again.",
    );
  // Apply links before recreating the services that read them.
  try {
    for (const line of linkLines(owed, await deps.applyLinks(rootDir, revisionId)))
      deps.print(line);
  } catch (error) {
    if (hostEffectUnreported(error)) return unknown(null, error);
    return contained(
      `The applied configuration's data links could not be applied, so nothing was recreated: ${messageOf(error)} Then run openmapx system converge again.`,
    );
  }
  for (const [index, serviceId] of plan.recreate.entries()) {
    const left = plan.recreate.slice(index);
    const before = run.recreated.length ? ` Recreated before: ${run.recreated.join(", ")}.` : "";
    if (signal.aborted)
      return contained(
        `Stopped before ${serviceId}. Not recreated: ${left.join(", ")}.${before} Run openmapx system converge again to continue.`,
      );
    if (held.deadlineAt - Date.now() < RELEASE_HEALTH_WAIT_MS + RECREATE_MARGIN_MS)
      return contained(
        `The converge's lease ends before ${serviceId} could be recreated and verified. Not recreated: ${left.join(", ")}.${before} Run openmapx system converge again.`,
      );
    // A previous recreate or link operation may have taken minutes. An
    // operator's intervening stop must win, even with our service lease.
    try {
      const expected = plan.targets.get(serviceId);
      const current = (await deps.inventory(infraDir)).filter(
        (value) => value.serviceId === serviceId,
      );
      if (
        !expected ||
        current.length !== 1 ||
        current[0]?.containerId !== expected.containerId ||
        current[0].state !== expected.state ||
        (await deps.imageIdOf(expected.reference)) !== expected.imageId
      )
        return contained(
          `The container or image for ${serviceId} changed. It was left alone.${before} Review its state before running openmapx system converge again.`,
        );
    } catch (error) {
      return contained(
        `Could not verify ${serviceId} before recreating it. It was left alone.${before} ${messageOf(error)}`,
      );
    }
    if (signal.aborted) return contained(`Stopped before recreating ${serviceId}.${before}`);
    if (!stillApplied(infraDir, revisionId))
      return contained(
        `The applied configuration changed while the converge ran, so ${serviceId} was not recreated.${before} Run openmapx system converge again.`,
      );
    deps.print(`Recreating ${serviceId}`);
    try {
      await deps.recreate({ infraDir, revisionId, serviceId, signal });
    } catch (error) {
      const rest = left.slice(1);
      const notRecreated = rest.length ? ` Not recreated: ${rest.join(", ")}.` : "";
      if (error instanceof ConvergeServiceFailure)
        return {
          ...contained(
            `${serviceId} could not be recreated: ${withoutStop(error.message)}.${notRecreated} Check it with openmapx services logs ${serviceId}, fix the cause, then run openmapx system converge again.`,
          ),
          failed: { serviceId, message: error.message },
        };
      if (error instanceof ConvergeStopped)
        return contained(
          `Stopped: ${serviceId} was recreated, but its health was not verified; check it with openmapx services logs ${serviceId}.${notRecreated} Run openmapx system converge again to continue.`,
        );
      return unknown(serviceId, error);
    }
    run.recreated.push(serviceId);
  }
  const changed = () =>
    contained(
      "The applied configuration changed during verification. Run openmapx system converge again.",
    );
  if (run.recreated.length === 0) return stillApplied(infraDir, revisionId) ? run : changed();
  // Each recreated container must now match the generation it was recreated from.
  let after: Readonly<Record<string, services.ServiceDrift>>;
  try {
    const known = new Set(input.registered);
    after = await deps.drift(
      infraDir,
      revisionId,
      (await deps.inventory(infraDir)).filter((value) => known.has(value.serviceId)),
    );
  } catch (error) {
    return contained(
      `The recreated services could not be verified: their drift could not be read (${withoutStop(messageOf(error))}). Run openmapx system converge again.`,
    );
  }
  if (!stillApplied(infraDir, revisionId)) return changed();
  const differing = run.recreated.filter((id) => after[id] !== "current");
  if (differing.length)
    return contained(
      differing
        .map(
          (id) =>
            `${id} was recreated, but its container still differs from the applied configuration (${after[id] ?? "unread"}). Check it with openmapx services logs ${id}.`,
        )
        .join(" "),
    );
  return run;
}

/** Why the services are busy, with the recovery when an interrupted converge holds them. */
function busyRefusal(error: HostTargetsBusyError): string {
  const holder = error.holder;
  const interrupted =
    holder?.ownerKind === HOST_CONVERGE_LEASE_KIND && holder.owner.executor === "host-cli"
      ? ` If no other openmapx system converge runs, that one was interrupted: release its services with openmapx control resolve --op ${holder.owner.operationKey} --as failed, then run openmapx system converge again.`
      : "";
  return `Nothing was recreated: ${error.message}${interrupted}`;
}

export interface HostConvergeInput {
  infraDir: string;
  signal: AbortSignal;
  /** How long the converge's lease lasts; two hours by default. */
  budgetMs?: number;
}

/**
 * Converges the host's containers on the applied configuration. Returns the
 * exit code: 0 once every eligible drifted service was recreated and verified,
 * otherwise 1 with what to do printed.
 */
export async function runHostConverge(
  input: HostConvergeInput,
  partial: Partial<HostConvergeDeps> = {},
): Promise<number> {
  const deps: HostConvergeDeps = { ...hostConvergeEffects, ...partial };
  try {
    return await convergeFromHost(input, deps);
  } catch (error) {
    deps.error(messageOf(error));
    return 1;
  }
}

async function convergeFromHost(input: HostConvergeInput, deps: HostConvergeDeps): Promise<number> {
  const { infraDir, signal } = input;
  if (deps.inAgent())
    throw new ConvergeRefused(
      "openmapx system converge runs on the host only, never in the operations agent.",
    );
  const open = deps.openUpdate(infraDir);
  if (open) throw new ConvergeRefused(open);
  const revisionId = appliedGeneration(infraDir);
  const registered = await deps.serviceIds();
  let operationKey = "";
  let run: ConvergeRun;
  try {
    run = await withHostTargets<ConvergeRun>(
      {
        kind: HOST_CONVERGE_LEASE_KIND,
        targets: registered,
        budgetMs: input.budgetMs ?? SERVICE_LEASE_BUDGET_MS,
        outcomeOf: (result) => result.outcome,
        // Refused before any effect: its targets are released as they were.
        contained: (error) => error instanceof ConvergeRefused,
      },
      async () => {
        const held = currentHostLease();
        if (!held) throw new Error("The converge holds no lease");
        operationKey = held.owner.operationKey;
        return convergeUnderLease({ infraDir, revisionId, registered, signal }, deps, {
          operationKey,
          deadlineAt: held.owner.deadlineAt,
        });
      },
    );
  } catch (error) {
    if (error instanceof HostTargetsBusyError) throw new ConvergeRefused(busyRefusal(error));
    throw error;
  }
  const { plan } = run;
  if (run.audited)
    try {
      deps.audit(infraDir, {
        action: "system.converge.ended",
        operationKey,
        recreated: run.recreated,
        ...(run.failed ? { failed: run.failed } : {}),
        ...(run.unknown ? { error: run.unknown.error } : { outcome: run.outcome }),
      });
    } catch (error) {
      deps.error(`The host audit file could not be written: ${messageOf(error)}`);
    }
  if (run.unknown) {
    const { serviceId } = run.unknown;
    const what =
      serviceId === null
        ? " Whether the data links were applied is unknown; nothing was recreated."
        : ` What became of ${serviceId} is unknown;${run.recreated.length ? ` recreated before it: ${run.recreated.join(", ")}.` : " nothing was recreated before it."}`;
    deps.error(
      `${run.failure}.${what} The converge keeps its services held: check the containers with openmapx control status, then run openmapx control resolve --op ${operationKey} --as failed and openmapx system converge again.`,
    );
    return 1;
  }
  deps.print(
    run.recreated.length
      ? `Recreated the drifted services: ${run.recreated.join(", ")}`
      : plan.recreate.length || plan.deferred.length || plan.leftAlone.length
        ? "No drifted service was recreated."
        : "No service had drifted; nothing was recreated.",
  );
  for (const note of plan.deferred) deps.print(`Deferred, ${note.id}: ${noteText(note)}`);
  if (plan.deferred.length) deps.print("Run `openmapx system converge` again to recreate it.");
  for (const note of plan.leftAlone) deps.print(`Left alone, ${note.id}: ${noteText(note)}`);
  if (run.failure !== null) {
    deps.error(run.failure);
    return 1;
  }
  return 0;
}
