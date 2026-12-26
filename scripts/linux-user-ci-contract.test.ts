import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

type Step = {
  name?: string;
  run?: string;
  if?: string;
  "continue-on-error"?: boolean;
};

const workflow = parse(
  readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
);
const job = workflow.jobs["test-linux-user"];
const steps: Step[] = job.steps;

describe("required Linux deployment-user gate", () => {
  it("keeps the pinned runtime, deployment identity, umask and failure handling", () => {
    const version = readFileSync(new URL("../.nvmrc", import.meta.url), "utf8").trim();
    const [image, digest] = job.container.image.split("@");
    expect(image).toBe(`node:${version}-bookworm`);
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(job.container.options).toBe("--user 1001:1001 --init");
    expect(job.env).toEqual({
      HOME: "/tmp/home",
      COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      OPENMAPX_TEST_DEPLOYMENT_USER: "1001",
    });
    expect(job.defaults.run.shell).toBe("bash");
    const confirmation = steps.find((step) => step.name === "Confirm the user and umask");
    expect(confirmation?.run).toContain("umask 002");
    expect(confirmation?.run).toContain('test "$(id -u)" = 1001 && test "$(umask)" = 0002');
    expect(job["continue-on-error"]).toBeUndefined();
    for (const step of steps) expect(step["continue-on-error"]).toBeUndefined();
  });

  it("runs every core and data-manager test file in one job, as the deployment user", () => {
    expect(job.strategy).toBeUndefined();
    const suites = steps.filter((step) => step.run?.includes("vitest run"));
    expect(suites).toHaveLength(1);
    expect(suites[0]?.if).toBeUndefined();
    const [setup, vitest] = suites[0]?.run?.split(" pnpm exec ") ?? [];
    expect(setup).toContain("umask 002 && ");
    // Whole directories, so no file can be left out by a list or a shard.
    expect(vitest?.trim()).toBe(
      "vitest run --project node --maxWorkers=3 packages/core services/data-manager",
    );
  });
});
