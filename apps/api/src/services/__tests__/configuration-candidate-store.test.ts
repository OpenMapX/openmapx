import { OpsClientError } from "@openmapx/core/ops";
import { describe, expect, it, vi } from "vitest";
import { JobObservationPending } from "../admin-job-failure";
import { findConfigurationCandidate } from "../configuration-candidate-store";
import { ApiOpsError } from "../ops-client";

/** What the agent answers the next `execute`. */
const agent = vi.hoisted(() => ({
  answer: async (): Promise<unknown> => undefined,
}));

vi.mock("../ops-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ops-client")>()),
  createApiOpsClient: () => ({
    execute: () => agent.answer(),
    status: vi.fn(),
    events: vi.fn(),
    cancel: vi.fn(),
    lookup: vi.fn(),
  }),
}));

const candidateId = "0f8e7b8a-4a5b-4c6d-9e0f-1a2b3c4d5e6f";

function refuse(error: OpsClientError) {
  agent.answer = async () => {
    throw error;
  };
}

describe("reading a retained configuration candidate back from the agent", () => {
  it("observes again later while an update recreates the agent", async () => {
    // The connection to the stopped agent is refused: the client reports `runtime`.
    refuse(new OpsClientError("runtime"));
    const read = findConfigurationCandidate(candidateId);
    await expect(read).rejects.toBeInstanceOf(JobObservationPending);
    await expect(read).rejects.toMatchObject({ reason: "transport" });
  });

  it("observes again later when the agent does not answer in time", async () => {
    refuse(new OpsClientError("timeout"));
    await expect(findConfigurationCandidate(candidateId)).rejects.toMatchObject({
      reason: "transport",
    });
  });

  it("observes again later while the agent is busy", async () => {
    refuse(new OpsClientError("busy", 503));
    await expect(findConfigurationCandidate(candidateId)).rejects.toMatchObject({
      reason: "busy",
    });
  });

  it("keeps a refusal of the read a failure", async () => {
    refuse(new OpsClientError("authorization", 403));
    const read = findConfigurationCandidate(candidateId);
    await expect(read).rejects.toBeInstanceOf(ApiOpsError);
    await expect(read).rejects.toMatchObject({ errorClass: "authorization" });
  });

  it("reads an absent candidate as none", async () => {
    agent.answer = async () => ({ execution: "sync", value: { record: null } });
    await expect(findConfigurationCandidate(candidateId)).resolves.toBeUndefined();
  });
});
