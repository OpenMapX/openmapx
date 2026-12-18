/** Build historical release handoffs for lease recovery tests. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { controlDigest } from "../control-records";
import { fixedChildAddress } from "../fixed-configuration-maintenance";
import { type ExecutionRef, executionRefSchema } from "../../ops/execution-ref";
import type { LeaseChildIntent } from "../../ops/lease-records";
import {
  RELEASE_HELPER_MODES,
  RELEASE_HELPER_STOP_GRACE_MS,
  RELEASE_ROOT_KINDS,
  type ReleaseRootKind,
} from "../../ops/release-helper-records";

const uuid = z.uuid();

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
