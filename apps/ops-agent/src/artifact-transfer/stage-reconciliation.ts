import type { Meta } from "./stage-records";

export const REPLAY_RETENTION_MS = 7 * 86_400_000;

function settled(record: Meta["claims"][number]) {
  return record.settlement !== null && record.settlement.outcome !== "unknown";
}

/** Explicit deletion and expiry must agree. Neither the age of a stage nor a
 * successful inspection proves that a publication or export has finished. */
export function canReleaseStage(meta: Meta, activeStream: boolean) {
  return (
    !activeStream &&
    !["uploading", "validating", "claimed"].includes(meta.stage.state) &&
    meta.claims.every(settled)
  );
}

/** Called only after obtaining exclusive kernel ownership and re-reading
 * under the metadata writer. Return a replacement record, never do I/O.
 * Only uploads and validation in a private extraction tree can be settled
 * from the disappearance of a byte owner alone. */
export function failedStageAfterLease(meta: Meta): Meta | null {
  if (
    meta.stage.direction === "upload" &&
    ["uploading", "failed"].includes(meta.stage.state) &&
    !meta.claims.length
  ) {
    return { ...meta, stage: { ...meta.stage, state: "failed" } };
  }
  const current = meta.claims.at(-1);
  if (
    meta.stage.purpose !== "prepared-artifact" ||
    !["validating", "failed"].includes(meta.stage.state) ||
    current?.claim.use !== "validate-build" ||
    (current.settlement && current.settlement.outcome !== "failed") ||
    !meta.claims.slice(0, -1).every(settled)
  )
    return null;
  return {
    ...meta,
    stage: { ...meta.stage, state: "failed" },
    claims: [
      ...meta.claims.slice(0, -1),
      {
        ...current,
        settlement: { outcome: "failed", receiptId: current.claim.identity.executionId },
      },
    ],
  };
}
