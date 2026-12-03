import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { JobContext } from "./job-runner";

const database = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock("../db", () => ({ db: database }));

import { ExtensionPreflightError } from "./extension-errors";
import {
  extensionDatabaseStep,
  extensionStep,
  hasRetainedExtensionWorkflow,
  openExtensionWorkflow,
} from "./extension-workflow";

let directory: string | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function context() {
  directory = await mkdtemp(join(tmpdir(), "extension-cursor-"));
  const file = join(directory, "token");
  await writeFile(file, "a".repeat(43), { mode: 0o600 });
  vi.stubEnv("OPS_AGENT_TOKEN_FILE", file);
  const ctx: JobContext = {
    jobId: randomUUID(),
    jobType: "extension.install",
    execution: { owner: randomUUID(), version: 1 },
    payload: { original: true },
    signal: new AbortController().signal,
    log: async () => {},
    setProgress: async () => {},
    checkpoint: async (value) => {
      ctx.checkpointResult = value;
    },
  };
  return ctx;
}
it("resumes the original completed publication without redispatch and rejects changed intent or forged cursor", async () => {
  const ctx = await context(),
    publish = vi.fn(async () => ({ transactionId: "original" }));
  const first = await openExtensionWorkflow(ctx, { id: "original" });
  expect(await extensionStep(first, "publish.integration", { id: "one" }, publish)).toEqual({
    transactionId: "original",
  });
  const replacement = { ...ctx, execution: { owner: randomUUID(), version: 2 } };
  replacement.checkpoint = async (value) => {
    replacement.checkpointResult = value;
  };
  const second = await openExtensionWorkflow(replacement, { id: "original" });
  expect(await extensionStep(second, "publish.integration", { id: "one" }, publish)).toEqual({
    transactionId: "original",
  });
  expect(publish).toHaveBeenCalledTimes(1);
  await expect(openExtensionWorkflow(replacement, { id: "changed" })).rejects.toThrow();
});
it("opens the workflow of every extension job type and of no other job", async () => {
  for (const jobType of ["extension.disable", "extension.enable", "extension.purge"] as const) {
    const ctx = { ...(await context()), jobType };
    ctx.checkpoint = async (value) => {
      ctx.checkpointResult = value;
    };
    const workflow = await openExtensionWorkflow(ctx, { id: "maps" });
    expect(workflow.jobId).toBe(ctx.jobId);
    expect(hasRetainedExtensionWorkflow({ type: jobType, result: ctx.checkpointResult })).toBe(
      true,
    );
  }
  const other = { ...(await context()), jobType: "service.start" as const };
  await expect(openExtensionWorkflow(other, { id: "maps" })).rejects.toMatchObject({
    reason: "recovery_required",
  });
  expect(
    hasRetainedExtensionWorkflow({ type: "service.start", result: { _extensionWorkflow: {} } }),
  ).toBe(false);
});
it("fails a database step whose write refuses, instead of leaving it pending", async () => {
  const ctx = await context();
  const workflow = await openExtensionWorkflow(ctx, { id: "original" });
  const refusal = new ExtensionPreflightError('Service id "demo" belongs to extension "other"');
  database.transaction.mockRejectedValueOnce(refusal);
  await expect(extensionDatabaseStep(workflow, "names.claim", {}, async () => [])).rejects.toBe(
    refusal,
  );
  database.transaction.mockRejectedValueOnce(new Error("connection reset"));
  await expect(
    extensionDatabaseStep(workflow, "names.claim", {}, async () => []),
  ).rejects.toMatchObject({ reason: "recovery_required" });
});
