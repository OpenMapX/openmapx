import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
type Workflow = { on?: unknown; jobs: Record<string, { steps?: Step[] }> };

const SETUP = "./.github/actions/setup-workspace";
const directory = new URL("../.github/workflows/", import.meta.url);
const workflows = Object.fromEntries(
  readdirSync(directory)
    .filter((name) => name.endsWith(".yml"))
    .map((name) => [name, parse(readFileSync(new URL(name, directory), "utf8")) as Workflow]),
);
const action = parse(
  readFileSync(new URL("../.github/actions/setup-workspace/action.yml", import.meta.url), "utf8"),
) as { runs: { using: string; steps: Step[] } };

/**
 * Workflows that keep the setup steps inline: trusted or privileged contexts
 * must not run action code from the checked-out tree, release workflows own
 * their install flags, and the smoke tests install as an operator would.
 */
const INLINE_WORKFLOWS = [
  "docker.yml",
  "install-smoke.yml",
  "package-release.yml",
  "pr-title.yml",
  "update-smoke.yml",
];

const jobs = Object.entries(workflows).flatMap(([file, workflow]) =>
  Object.entries(workflow.jobs).map(([id, job]) => ({ file, id, steps: job.steps ?? [] })),
);
const usesAction = (step: Step, name: string) => step.uses?.split("@")[0] === name;

/** Triggers that run with repository secrets or write access for code from a fork. */
const PRIVILEGED_TRIGGERS = ["pull_request_target", "workflow_run"];

/** Event names of a workflow's `on`, which may be a string, a list or a mapping. */
function triggers(on: unknown): string[] {
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.map(String);
  if (typeof on === "object" && on !== null) return Object.keys(on);
  throw new Error(`unexpected workflow trigger ${JSON.stringify(on)}`);
}

describe("workspace setup in workflows", () => {
  it("installs pnpm, the .nvmrc Node and the frozen lockfile", () => {
    const { using, steps } = action.runs;
    expect(using).toBe("composite");
    expect(steps.map((step) => step.uses?.split("@")[0] ?? step.run)).toEqual([
      "pnpm/action-setup",
      "actions/setup-node",
      "pnpm install --frozen-lockfile",
    ]);
    expect(steps[1]?.with).toEqual({
      "node-version-file": ".nvmrc",
      "package-manager-cache": false,
    });
  });

  it("restores no pnpm store, which takes longer than fetching the packages", () => {
    for (const { file, id, steps } of jobs)
      for (const step of steps)
        if (usesAction(step, "actions/setup-node"))
          expect(step.with?.cache, `${file}#${id}`).toBeUndefined();
  });

  it("uses the shared setup everywhere except the inline workflows", () => {
    const inline = jobs
      .filter(({ steps }) => steps.some((step) => usesAction(step, "pnpm/action-setup")))
      .map(({ file, id }) => (INLINE_WORKFLOWS.includes(file) ? file : `${file}#${id}`));
    expect([...new Set(inline)].sort()).toEqual([...INLINE_WORKFLOWS].sort());
  });

  it("reads every form of a workflow trigger", () => {
    expect(triggers("pull_request_target")).toEqual(["pull_request_target"]);
    expect(triggers(["push", "workflow_run"])).toEqual(["push", "workflow_run"]);
    expect(triggers({ pull_request: null, schedule: [] })).toEqual(["pull_request", "schedule"]);
    expect(() => triggers(undefined)).toThrow();
  });

  it("checks out the repository before the shared setup and never in a privileged workflow", () => {
    for (const { file, id, steps } of jobs) {
      const setup = steps.findIndex((step) => step.uses === SETUP);
      if (setup === -1) continue;
      expect(INLINE_WORKFLOWS, `${file}#${id}`).not.toContain(file);
      const checkout = steps.findIndex((step) => usesAction(step, "actions/checkout"));
      expect(checkout, `${file}#${id}`).toBeGreaterThanOrEqual(0);
      expect(checkout, `${file}#${id}`).toBeLessThan(setup);
    }
    for (const [file, workflow] of Object.entries(workflows)) {
      if (!triggers(workflow.on).some((event) => PRIVILEGED_TRIGGERS.includes(event))) continue;
      const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
      expect(
        steps.some((step) => step.uses === SETUP),
        file,
      ).toBe(false);
    }
  });
});
