import type { AdminJobType } from "@openmapx/core/jobs";
import { afterEach, describe, expect, it, vi } from "vitest";

const readReleaseStatus = vi.hoisted(() => vi.fn());
vi.mock("../release-status", () => ({ readReleaseStatus }));

const { refuseWhileUpdateOpen, UpdateOpenConflict, UpdateOpenUnknown } = await import(
  "../open-update-guard"
);

const updateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";

function open(): void {
  readReleaseStatus.mockResolvedValue({
    update: { updateId, from: { releaseId: "1.0.0" }, to: { releaseId: "1.1.0" } },
    progress: null,
    open: true,
  });
}

afterEach(() => {
  vi.clearAllMocks();
  readReleaseStatus.mockReset();
});

describe("refuseWhileUpdateOpen", () => {
  it("refuses a route's service.restart while an update is open and passes finish and revert", async () => {
    open();
    const refusal = refuseWhileUpdateOpen("service.restart", {}, "admin");
    await expect(refusal).rejects.toBeInstanceOf(UpdateOpenConflict);
    await expect(refusal).rejects.toMatchObject({
      statusCode: 409,
      code: "update_open",
      updateId,
      message: "An update to 1.1.0 is open. Finish it or return to 1.0.0 first.",
    });
    await expect(
      refuseWhileUpdateOpen("system.update", { operation: "finish" }, "admin"),
    ).resolves.toBeUndefined();
    // Not yet a job type of this release; a later one adds it.
    await expect(
      refuseWhileUpdateOpen("system.revert" as AdminJobType, {}, "admin"),
    ).resolves.toBeUndefined();
  });

  it("refuses an update's check and apply while an update is open", async () => {
    open();
    for (const operation of ["check", "apply"])
      await expect(
        refuseWhileUpdateOpen("system.update", { operation }, "admin"),
      ).rejects.toBeInstanceOf(UpdateOpenConflict);
  });

  it("does not refuse jobs the system enqueues", async () => {
    open();
    await expect(
      refuseWhileUpdateOpen("backup.operation.run", { operation: "delete" }, null),
    ).resolves.toBeUndefined();
    expect(readReleaseStatus).not.toHaveBeenCalled();
  });

  it("does not ask the agent for jobs that change nothing on the host", async () => {
    open();
    await expect(refuseWhileUpdateOpen("integration.reload", {}, "admin")).resolves.toBeUndefined();
    expect(readReleaseStatus).not.toHaveBeenCalled();
  });

  it("passes host changes while no update is open", async () => {
    readReleaseStatus.mockResolvedValue({ update: null, progress: null, open: false });
    await expect(refuseWhileUpdateOpen("service.restart", {}, "admin")).resolves.toBeUndefined();
  });

  it("refuses when the agent does not report whether an update is open", async () => {
    readReleaseStatus.mockResolvedValue({ unavailable: true });
    await expect(refuseWhileUpdateOpen("service.restart", {}, "admin")).rejects.toMatchObject({
      statusCode: 409,
      code: "update_open_unknown",
      message: "The operations agent did not report whether an update is open; try again.",
    });
    await expect(refuseWhileUpdateOpen("service.restart", {}, "admin")).rejects.toBeInstanceOf(
      UpdateOpenUnknown,
    );
  });
});
