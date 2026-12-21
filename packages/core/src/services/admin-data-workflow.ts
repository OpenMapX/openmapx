/** Business progress, never execution authority. Uses original indexed private
 * records so retention/capacity/recovery remain owned by the control family. */
import { controlDigest } from "../build-artifacts/control-records";
import { readDataWorkflowProgress } from "../build-artifacts/data-update-records";
import {
  type ExecutionHandle,
  hasDataUpdateSelection,
  verifyDataWorkflowCheckpoint,
} from "../build-artifacts/execution-record";
import { AnchoredDirectory, identity, sameInode } from "../build-artifacts/filesystem";
import { writePrivateRecord } from "../build-artifacts/private-records";
import { canonicalJson } from "../ops/canonical-json";
import { type DataWorkflowReceipt, dataWorkflowReceiptSchema } from "../ops/job-evidence";

const phases = ["osm", "transit", "fonts", "build", "link", "complete"] as const;
export async function openAdminDataWorkflow(options: {
  dataRoot: string;
  operationKey: string;
  fingerprint: string;
  authority: ExecutionHandle;
}): Promise<{
  read(): DataWorkflowReceipt | null;
  checkpoint(receipt: DataWorkflowReceipt): Promise<void>;
}> {
  const state = options.authority;
  if (
    state.kind !== "data.update" ||
    state.execution.operationKey !== options.operationKey ||
    state.execution.fingerprint !== options.fingerprint
  )
    throw Error("Original Full Update owner required");
  const root = new AnchoredDirectory(options.dataRoot),
    trusted = new AnchoredDirectory(state.installation.dataRoot);
  try {
    if (!sameInode(identity(root.stat), identity(trusted.stat)))
      throw Error("Foreign workflow data root");
  } finally {
    root.close();
    trusted.close();
  }
  const name = `data-workflow-${state.execution.operationKey}.json`;
  const read = () => {
    try {
      return readDataWorkflowProgress(state);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  const selected = hasDataUpdateSelection(state);
  const existing = read();
  if (existing && selected) await verifyDataWorkflowCheckpoint(state, existing);
  return {
    read,
    async checkpoint(value) {
      const receipt = dataWorkflowReceiptSchema.parse(value);
      if (!selected) throw Error("Legacy Full Update permits observation only");
      await verifyDataWorkflowCheckpoint(state, receipt);
      const prior = read();
      if (prior) {
        if (
          phases.indexOf(receipt.phase) < phases.indexOf(prior.phase) ||
          prior.children.some(
            (child, index) => controlDigest(child) !== controlDigest(receipt.children[index]),
          ) ||
          prior.completedBuildIds.some((id) => !receipt.completedBuildIds.includes(id)) ||
          prior.failedBuildIds.some((id) => !receipt.failedBuildIds.includes(id)) ||
          prior.skippedBuildIds.some((id) => !receipt.skippedBuildIds.includes(id)) ||
          (prior.revisionId !== undefined && prior.revisionId !== receipt.revisionId)
        )
          throw Error("Workflow progress cannot be replaced or rewound");
        if (canonicalJson(prior) === canonicalJson(receipt)) return;
      }

      const record = {
        version: 1 as const,
        operationKey: state.execution.operationKey,
        fingerprint: state.execution.fingerprint,
        receipt,
      };
      if (Buffer.byteLength(canonicalJson(record)) > 65536)
        throw Error("Workflow checkpoint exceeds retention capacity");
      writePrivateRecord(state.installation, "observations", name, record, !prior);
    },
  };
}
