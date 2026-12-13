import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, describe, expect, it, vi } from "vitest";

const authSecret = vi.hoisted(() => {
  const previous = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET ??= "standalone-jobs-retired-unit-only-secret";
  return { previous };
});
afterAll(() => {
  if (authSecret.previous === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = authSecret.previous;
});
vi.mock("../../db", () => ({ db: {} }));

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RETIRED = ["standalone.preview", "standalone.install", "standalone.remove"];

describe("retired standalone integration jobs", () => {
  it("offers no standalone producer and recovers no standalone job", async () => {
    const runner = await import("../job-runner");
    expect("enqueueStandalone" in runner.jobRunner).toBe(false);
    expect(runner).not.toHaveProperty("RetainedJobConflict");
    for (const type of RETIRED) {
      expect(runner.AGENT_RECOVERABLE_ADMIN_JOB_TYPES).not.toContain(type);
      expect(runner.RESTART_FAILS_ADMIN_JOB_TYPES).not.toContain(type);
    }
  });

  it("registers no standalone job handler at startup", () => {
    const app = readFileSync(join(SRC, "app.ts"), "utf8");
    expect(app).toContain('jobRunner.register("extension.install"');
    expect(app).not.toMatch(/jobRunner\.register\(\s*["']standalone\./);
    expect(app).not.toContain("standalone-integrations/");
  });

  it("keeps no standalone checkpoint as an unsettled or cancellable operation", async () => {
    const { hasUnsettledManagedOperation, noUnsettledManagedOperation } = await import(
      "../admin-job-state"
    );
    expect(
      hasUnsettledManagedOperation({ _standalone: { body: "{}" }, _standaloneSettled: false }, {}),
    ).toBe(false);
    expect(new PgDialect().sqlToQuery(noUnsettledManagedOperation()).sql).not.toContain(
      "_standalone",
    );
  });
});
