/**
 * How an installed release launches a candidate's release helper (interface
 * version 1): the image label it negotiates over, the literal `docker run`
 * arguments, the deadline of each helper child, the lease tree recorded before
 * the container exists, and the one settlement every release attempt uses. An
 * installed release launches every later candidate's helper this way, so none
 * of it changes without a new interface version.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { controlDigest } from "../build-artifacts/control-records";
import { fixedChildAddress } from "../build-artifacts/fixed-configuration-maintenance";
import { canonicalJson } from "./canonical-json";
import { type ExecutionRef, executionRefSchema } from "./execution-ref";
import type { LeaseChildIntent, LeaseSettlement } from "./lease-records";
import {
  RELEASE_HELPER_ADOPT_MS,
  RELEASE_HELPER_BUDGET_MS,
  RELEASE_HELPER_CONTAINER_LABEL,
  RELEASE_HELPER_ENTRY,
  RELEASE_HELPER_INTERFACE_VERSIONS,
  RELEASE_HELPER_MODES,
  RELEASE_HELPER_STOP_GRACE_MS,
  RELEASE_OUTCOMES,
  RELEASE_ROOT_KINDS,
  type ReleaseOutcome,
  type ReleaseRootKind,
} from "./release-helper-records";

export type { ReleaseRootKind };

/** The running agent's identity and the host sources of its mounts, as `docker container inspect` reports them. */
export interface ReleaseHelperLaunchFacts {
  user: string;
  groups: readonly string[];
  dockerSocketSource: string;
  rootMounts: readonly { source: string; target: string; readOnly: boolean }[];
}

const MOUNT_PATH = /^\/[^,\n\r]*$/;
const LABEL_GRAMMAR = /^[1-9][0-9]{0,3}(,[1-9][0-9]{0,3})*$/;
const uuid = z.uuid();

/** The interface versions an image's label names; anything but the exact grammar names none. */
export function parseHelperInterfaceVersions(label: string | null | undefined): number[] {
  if (typeof label !== "string" || !LABEL_GRAMMAR.test(label)) return [];
  return label.split(",").map(Number);
}

/** The highest interface version both sides speak, or null when they share none. */
export function negotiateHelperInterface(
  candidate: readonly number[],
  launcher: readonly number[] = RELEASE_HELPER_INTERFACE_VERSIONS,
): number | null {
  const common = candidate.filter((version) => launcher.includes(version));
  return common.length ? Math.max(...common) : null;
}

export function releaseHelperContainerName(attemptId: string): string {
  return `openmapx-release-helper-${uuid.parse(attemptId)}`;
}

function rejected(): never {
  throw Error("Release helper launch rejected");
}

function underOrAt(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/**
 * The `docker run` arguments of a helper: the verified candidate image, never
 * pulled, with the agent's identity, its Docker socket and its bind mounts at
 * or under the instance directory, outermost first, no network and confined
 * resources. The container is kept after it exits so its exit code can be read.
 */
export function releaseHelperRunArgs(
  facts: ReleaseHelperLaunchFacts,
  input: { rootDir: string; attemptId: string; attemptFile: string; helperImageId: string },
): string[] {
  const attemptId = uuid.safeParse(input.attemptId);
  const { rootDir, attemptFile, helperImageId } = input;
  const state = `${rootDir}/infra/docker/state`;
  if (
    !attemptId.success ||
    !MOUNT_PATH.test(rootDir) ||
    rootDir.endsWith("/") ||
    !/^sha256:[a-f0-9]{64}$/.test(helperImageId) ||
    !MOUNT_PATH.test(attemptFile) ||
    !attemptFile.startsWith(`${state}/`) ||
    attemptFile.split("/").some((segment) => segment === "." || segment === "..") ||
    !/^[0-9]+(?::[0-9]+)?$/.test(facts.user) ||
    facts.groups.some((group) => !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(group)) ||
    !MOUNT_PATH.test(facts.dockerSocketSource) ||
    facts.rootMounts.length === 0 ||
    facts.rootMounts.some(
      (mount) =>
        !MOUNT_PATH.test(mount.source) ||
        !MOUNT_PATH.test(mount.target) ||
        !underOrAt(mount.target, rootDir),
    )
  )
    rejected();
  const mounts = [
    { source: facts.dockerSocketSource, target: "/var/run/docker.sock", readOnly: false },
    ...[...facts.rootMounts].sort((left, right) => left.target.length - right.target.length),
  ];
  if (new Set(mounts.map((mount) => mount.target)).size !== mounts.length) rejected();
  return [
    "run",
    "--detach",
    "--pull=never",
    "--name",
    releaseHelperContainerName(attemptId.data),
    "--label",
    `${RELEASE_HELPER_CONTAINER_LABEL}=${attemptId.data}`,
    "--user",
    facts.user,
    ...facts.groups.flatMap((group) => ["--group-add", group]),
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=64m",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    "512m",
    "--pids-limit",
    "256",
    ...mounts.flatMap((mount) => [
      "--mount",
      `type=bind,source=${mount.source},target=${mount.target}${mount.readOnly ? ",readonly" : ""}`,
    ]),
    "--env",
    `OPENMAPX_ROOT_DIR=${rootDir}`,
    "--env",
    `OPENMAPX_RELEASE_HELPER_ATTEMPT=${attemptFile}`,
    "--workdir",
    "/app/apps/ops-agent",
    "--entrypoint",
    "/sbin/tini",
    helperImageId,
    "--",
    "node",
    RELEASE_HELPER_ENTRY,
  ];
}

/**
 * childDeadlineAt = min(launchedAt + 24 h, rootDeadlineAt − 1 h); stopAt =
 * childDeadlineAt + RELEASE_HELPER_STOP_GRACE_MS, never after the root. Null
 * when the child would have less than RELEASE_HELPER_ADOPT_MS: launch nothing.
 * For the first child, launched minutes after the 26-hour root was admitted,
 * this is launch + 24 h.
 */
export function releaseHelperDeadlines(
  launchedAt: number,
  rootDeadlineAt: number,
): { childDeadlineAt: number; stopAt: number } | null {
  if (!Number.isSafeInteger(launchedAt) || !Number.isSafeInteger(rootDeadlineAt))
    throw Error("Invalid release helper deadline");
  const childDeadlineAt = Math.min(
    launchedAt + RELEASE_HELPER_BUDGET_MS,
    rootDeadlineAt - RELEASE_HELPER_STOP_GRACE_MS,
  );
  if (childDeadlineAt - launchedAt < RELEASE_HELPER_ADOPT_MS) return null;
  return {
    childDeadlineAt,
    stopAt: Math.min(childDeadlineAt + RELEASE_HELPER_STOP_GRACE_MS, rootDeadlineAt),
  };
}

/** The key of a release root's `release-handoff` step child, derived from the root's key. */
export function releaseStepKey(operationKey: string): string {
  const d = createHash("sha256")
    .update("openmapx-release-step\0")
    .update(executionRefSchema.shape.operationKey.parse(operationKey))
    .digest("hex");
  return `${d.slice(0, 8)}-${d.slice(8, 12)}-4${d.slice(13, 16)}-8${d.slice(17, 20)}-${d.slice(20, 32)}`;
}

function childExecution(
  address: ReturnType<typeof fixedChildAddress>,
  operationFingerprint: string,
  deadlineAt: number,
): ExecutionRef {
  return {
    ...address,
    operationFingerprint,
    deadlineAt,
    fingerprint: controlDigest({ kind: "release-helper", operationFingerprint, deadlineAt }),
  };
}

/**
 * The two children recorded before a helper container exists. `step` is the
 * maintenance's reserved release-handoff step, or for a finish or revert root
 * the address derived from the root's key. The helper adopts only its own child.
 */
export function releaseLeaseTree(input: {
  root: { owner: ExecutionRef; ownerKind: ReleaseRootKind; targets: readonly string[] };
  step: { execution: ExecutionRef } | null;
  attempt: {
    updateId: string;
    attemptId: string;
    mode: Exclude<(typeof RELEASE_HELPER_MODES)[number], "plan">;
    number: number;
  };
  childDeadlineAt: number;
}): { step: LeaseChildIntent; helper: LeaseChildIntent } {
  const { root, attempt, childDeadlineAt } = input;
  const owner = executionRefSchema.parse(root.owner);
  const rootDeadlineAt = owner.deadlineAt;
  const updateId = uuid.parse(attempt.updateId);
  const attemptId = uuid.parse(attempt.attemptId);
  if (
    !RELEASE_ROOT_KINDS.includes(root.ownerKind) ||
    owner.executor !== "ops-agent" ||
    (root.ownerKind === "configurationMaintenance.prepare") !== (input.step !== null) ||
    (attempt.mode as string) === "plan" ||
    !RELEASE_HELPER_MODES.includes(attempt.mode) ||
    !Number.isSafeInteger(attempt.number) ||
    attempt.number < 1 ||
    attempt.number > 64 ||
    !Number.isSafeInteger(childDeadlineAt) ||
    childDeadlineAt > rootDeadlineAt - RELEASE_HELPER_STOP_GRACE_MS
  )
    throw Error("Invalid release lease tree");
  const stepExecution = input.step
    ? executionRefSchema.parse(input.step.execution)
    : childExecution(
        fixedChildAddress(owner.operationKey, "release-handoff", 0, "ops-agent"),
        controlDigest({ kind: "release-helper", updateId }),
        rootDeadlineAt,
      );
  if (stepExecution.executor !== "ops-agent" || stepExecution.deadlineAt !== rootDeadlineAt)
    throw Error("Invalid release lease tree");
  const targets = [...root.targets];
  const step: LeaseChildIntent = {
    key: releaseStepKey(owner.operationKey),
    parentKey: null,
    parent: owner,
    execution: stepExecution,
    kind: "release-helper",
    phase: "release-handoff",
    recipient: "ops-agent",
    targets,
  };
  const helper: LeaseChildIntent = {
    key: attemptId,
    parentKey: step.key,
    parent: stepExecution,
    execution: childExecution(
      fixedChildAddress(
        stepExecution.operationKey,
        "release-helper",
        attempt.number - 1,
        "host-cli",
      ),
      controlDigest({ kind: "release-helper", updateId, attemptId, mode: attempt.mode }),
      childDeadlineAt,
    ),
    kind: "release-helper",
    phase: "release-helper",
    recipient: "release-helper",
    targets: [...targets],
  };
  return { step, helper };
}

/**
 * The revision id under which an attempt of an update commits the
 * candidate's generation. It depends on the update and the attempt alone, so
 * a later attempt, and the launcher, recognise that commit when no progress
 * recorded it.
 */
export function releaseCommitRevisionId(updateId: string, attemptId: string): string {
  const digest = createHash("sha256")
    .update(`openmapx-release-commit\0${updateId}\0${attemptId}`)
    .digest("base64url");
  return `cfg1_${digest}`;
}

/**
 * The settlement of a helper child, the step child above it, and a host-CLI
 * release root: always known, with the release outcome in the receipt. An
 * unknown release outcome is fenced by the open update record, never by the
 * lease.
 */
export function releaseLeaseSettlement(
  identity: ExecutionRef,
  input: { updateId: string; attemptId: string; outcome: ReleaseOutcome },
): LeaseSettlement {
  if (!RELEASE_OUTCOMES.includes(input.outcome)) throw Error("Invalid release outcome");
  const receipt = {
    kind: "release-attempt",
    updateId: uuid.parse(input.updateId),
    attemptId: uuid.parse(input.attemptId),
    outcome: input.outcome,
  };
  return {
    identity: executionRefSchema.parse(identity),
    outcome:
      input.outcome === "contained" || input.outcome === "rolled_back" ? "contained" : "committed",
    publication: "committed",
    terminalReceiptDigest: createHash("sha256").update(canonicalJson(receipt)).digest("hex"),
  };
}
