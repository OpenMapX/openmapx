import { isTrustedConfigurationApplyOperation } from "@openmapx/core/ops";
import type { TrustedOpsDataSource } from "./policy";

/** A configuration apply carries its payload beside the operation, which names it by digest. */
export const configurationPayloadSource: TrustedOpsDataSource = {
  claim: async (operation, _fingerprint, signal, owner) =>
    isTrustedConfigurationApplyOperation(operation) && owner?.role === "api" && !signal.aborted
      ? { revisionId: operation.revisionId, values: {} }
      : null,
};
