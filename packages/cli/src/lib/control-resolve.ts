import type { StoredLeaseRecord } from "@openmapx/core/build-artifacts";
import {
  createDataManagerTransport,
  DataManagerHttpError,
  inspectDataConfigurationFence,
  settleDataConfigurationFence,
} from "@openmapx/core/data-manager-sdk";
import { z } from "zod";
import { cliDataManagerToken } from "./data-manager-token";
import { dataManagerUrl } from "./data-manager-url";

/** The lease binds the settlement to this exact fence. */
const fenceEvidenceSchema = z.object({
  maintenanceId: z.uuid(),
  candidateId: z.uuid(),
  planDigest: z.string(),
});

export async function settleMaintenanceFence(
  lease: StoredLeaseRecord,
  as: "committed" | "failed",
): Promise<void> {
  const fence = lease.children.find((child) => child.phase === "configuration-fence");
  if (!fence) return;
  const evidence = fenceEvidenceSchema.parse(fence.evidence);
  const transport = createDataManagerTransport({
    baseUrl: dataManagerUrl(),
    authToken: cliDataManagerToken(),
    requestTimeoutMs: 15000,
    maxJsonBytes: 65536,
  });
  try {
    await settleDataConfigurationFence(
      { ...evidence, outcome: as === "committed" ? "applied" : "contained" },
      { transport },
    );
  } catch (error) {
    if (!(error instanceof DataManagerHttpError) || (error.status !== 404 && error.status !== 409))
      throw error;
    // A refusal for good ends the maintenance only when nothing is left
    // fenced: no fence row (the preparation never reached data-manager), or a
    // row data-manager settled otherwise. A row still prepared keeps every data
    // job refused, so the resolution stops and says so.
    if (error.status === 409) {
      const current = await inspectDataConfigurationFence(evidence.maintenanceId, {
        transport,
        candidateId: evidence.candidateId,
      });
      if (current.state !== "settled")
        throw new Error(
          `Data-manager refused to settle the fence of maintenance ${evidence.maintenanceId} (${error.message}) and still holds it ${current.state} for revision ${current.revisionId}: no data job runs until it is settled. The lease evidence no longer matches data-manager's fence; inspect both before resolving it again.`,
        );
    }
  }
}
