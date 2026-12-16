import type { ExecutionRef } from "../ops/execution-identity";
import { type ControlInstallation, controlDigest } from "./control-records";
import {
  type ControlDelegation,
  type ControlTransportPrincipal,
  inspectRemoteDelegation,
} from "./execution-record";
/** Data-manager's receiver for executions the agent or the host CLI issued.
 * The caller's token says who sent them; the delegation names them. */
export function inspectDataExecutionAdmission(
  installation: ControlInstallation,
  input: {
    delegation?: ControlDelegation;
    input: import("../services/data-manager/contracts/executions").DataExecutionInput;
    transportPrincipal: Exclude<ControlTransportPrincipal, "data-manager">;
    operationKey: string;
    operationFingerprint: string;
    requestedDeadlineAt?: number;
  },
) {
  if (installation.role !== "data-manager") throw Error("Data-manager receiver required");
  if (!input.delegation) return null;
  const delegation = inspectRemoteDelegation(
    installation,
    input.delegation,
    input.transportPrincipal,
  );
  if (
    delegation.kind !== input.input.kind ||
    delegation.execution.operationKey !== input.operationKey ||
    delegation.execution.operationFingerprint !== input.operationFingerprint ||
    delegation.execution.deadlineAt !== input.requestedDeadlineAt ||
    delegation.leaseId !== null
  )
    throw Error("Unsupported or mismatched delegated data leaf");
  return Object.freeze({
    execution: delegation.execution,
    parent: delegation.verifiedParent,
    serviceIds: delegation.serviceIds,
    async adopt(execution: ExecutionRef) {
      if (controlDigest(execution) !== controlDigest(delegation.execution))
        throw Error("Normalized data child differs from delegation");
      return undefined;
    },
  });
}
