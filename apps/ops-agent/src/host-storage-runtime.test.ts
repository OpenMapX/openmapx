import type { OpsOperation } from "@openmapx/core/ops";
import type { measureStorage } from "@openmapx/core/storage";
import { describe, expect, it, vi } from "vitest";
import { testExecution } from "./__fixtures__/execution";
import { installHostStorageRuntime } from "./host-storage-runtime";
import {
  createUnavailableRuntime,
  dispatchOpsOperation,
  type OpsExecutionContext,
} from "./runtime";

const infraDir = "/srv/openmapx/infra/docker";
const status = { measuredAt: "2026-11-25T10:00:00.000Z", filesystems: [] };

const contextFor = (operation: OpsOperation): OpsExecutionContext => ({
  execution: testExecution(),
  signal: new AbortController().signal,
  emitLog: () => undefined,
  claim: {
    fingerprint: "f".repeat(64),
    operation,
    source: "registry",
    capability: { revisionId: "registry-v1", values: {} },
  },
});

const setup = (drivers: Array<string | Error>) => {
  const runtime = createUnavailableRuntime();
  const execFile = vi.fn(async () => {
    const next = drivers.shift();
    if (next instanceof Error) throw next;
    return { stdout: `${next}\n`, stderr: "" };
  });
  const measure = vi.fn<typeof measureStorage>(async () => status);
  installHostStorageRuntime(runtime, { infraDir, execFile, measure });
  const inspect = () =>
    dispatchOpsOperation(
      runtime,
      { kind: "host.storage.inspect" },
      contextFor({ kind: "host.storage.inspect" }),
    );
  return { execFile, measure, inspect };
};

describe("host storage runtime", () => {
  it("measures the data, backup and state mounts and Docker's root on an overlay driver", async () => {
    const { execFile, measure, inspect } = setup(["overlay2"]);
    await expect(inspect()).resolves.toEqual(status);
    expect(measure).toHaveBeenCalledWith({
      data: `${infraDir}/data`,
      backups: `${infraDir}/backups`,
      state: `${infraDir}/state`,
      docker: "/",
    });
    expect(execFile).toHaveBeenCalledWith(
      "docker",
      ["info", "--format", "{{.Driver}}"],
      expect.objectContaining({ timeout: 5_000, maxBuffer: 4096 }),
    );
  });

  it("leaves Docker out with another storage driver", async () => {
    const { measure, inspect } = setup(["btrfs"]);
    await inspect();
    expect(measure).toHaveBeenCalledTimes(1);
    expect(measure).toHaveBeenCalledWith({
      data: `${infraDir}/data`,
      backups: `${infraDir}/backups`,
      state: `${infraDir}/state`,
    });
  });

  it("asks again after an empty driver answer", async () => {
    const { execFile, measure, inspect } = setup(["", "overlay2"]);
    await inspect();
    await inspect();
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(measure.mock.calls.map(([roots]) => "docker" in roots)).toEqual([false, true]);
  });

  it("gives up without measuring when the operation is aborted during the driver read", async () => {
    const runtime = createUnavailableRuntime();
    const controller = new AbortController();
    const execFile = vi.fn(async () => {
      controller.abort();
      throw new Error("aborted");
    });
    const measure = vi.fn<typeof measureStorage>(async () => status);
    installHostStorageRuntime(runtime, { infraDir, execFile, measure });
    const operation: OpsOperation = { kind: "host.storage.inspect" };
    await expect(
      dispatchOpsOperation(runtime, operation, {
        ...contextFor(operation),
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(measure).not.toHaveBeenCalled();
  });

  it("asks for the driver again only until one read succeeds", async () => {
    const { execFile, measure, inspect } = setup([new Error("daemon busy"), "overlayfs"]);
    await inspect();
    await inspect();
    await inspect();
    expect(measure.mock.calls.map(([roots]) => "docker" in roots)).toEqual([false, true, true]);
    expect(execFile).toHaveBeenCalledTimes(2);
  });
});
