/** Release interface negotiation and durable lease and settlement identities. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "./canonical-json";
import { type ExecutionRef, executionRefSchema } from "./execution-ref";
import type { LeaseSettlement } from "./lease-records";
import {
  RELEASE_HELPER_INTERFACE_VERSIONS,
  RELEASE_OUTCOMES,
  type ReleaseOutcome,
  type ReleaseRootKind,
} from "./release-helper-records";

export type { ReleaseRootKind };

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
