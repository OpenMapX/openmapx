import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { reportNightlyRun } from "./nightly-failure-issue.mjs";

const directory = new URL("../.github/workflows/", import.meta.url);
const read = (name: string) => parse(readFileSync(new URL(name, directory), "utf8"));
const TITLE = "Install smoke: nightly run is failing";

interface Run {
  id: number;
  run_number: number;
  conclusion: string;
  head_sha: string;
  created_at: string;
  html_url: string;
}
interface Issue {
  number: number;
  title: string;
  body: string;
  state: string;
  user: { login: string };
  labels?: string[];
  pull_request?: object;
}

/** The night `run_number`, where night 1 is December 1. */
const night = (run_number: number, conclusion: string): Run => ({
  id: 1000 + run_number,
  run_number,
  conclusion,
  head_sha: String(run_number).padStart(40, "0"),
  created_at: `2026-12-${String(run_number).padStart(2, "0")}T03:41:00Z`,
  html_url: `https://github.test/runs/${1000 + run_number}`,
});

function repository(runs: Run[], issues: Issue[] = [], jobs: object[] = []) {
  const comments: { issue_number: number; body: string }[] = [];
  const requests: Record<string, unknown>[] = [];
  const github = {
    paginate: async (endpoint: string, request: Record<string, unknown>) => {
      requests.push(request);
      if (endpoint === "jobs") return jobs;
      return issues.filter((issue) => issue.state === request.state);
    },
    rest: {
      actions: {
        listJobsForWorkflowRun: "jobs",
        listWorkflowRuns: async (request: Record<string, unknown>) => {
          requests.push(request);
          return { data: { workflow_runs: runs.toSorted((a, b) => b.run_number - a.run_number) } };
        },
      },
      issues: {
        listForRepo: "issues",
        create: async ({ title, body, labels }: Pick<Issue, "title" | "body" | "labels">) => {
          const user = { login: "github-actions[bot]" };
          issues.push({ number: issues.length + 1, title, body, labels, state: "open", user });
        },
        update: async ({ issue_number, ...change }: { issue_number: number }) => {
          Object.assign(issues.find((issue) => issue.number === issue_number) ?? {}, change);
        },
        createComment: async (comment: (typeof comments)[number]) => {
          comments.push(comment);
        },
      },
    },
  };
  const report = (run: Run) =>
    reportNightlyRun({
      github,
      context: {
        repo: { owner: "OpenMapX", repo: "openmapx" },
        serverUrl: "https://github.test",
        payload: { workflow_run: { ...run, name: "Install smoke", workflow_id: 7 } },
      },
    });
  return { issues, comments, requests, report };
}

const opened = (overrides: Partial<Issue> = {}): Issue => ({
  number: 1,
  title: TITLE,
  body: "earlier report",
  state: "open",
  user: { login: "github-actions[bot]" },
  ...overrides,
});

describe("nightly failure issue", () => {
  it("opens an issue that names the failed step and the range to search", async () => {
    const [passed, first, latest] = [night(1, "success"), night(2, "failure"), night(3, "failure")];
    const { issues, requests, report } = repository(
      [passed, first, latest],
      [],
      [
        {
          name: "fresh install",
          conclusion: "failure",
          html_url: "https://github.test/job/5",
          steps: [
            { name: "Check out", conclusion: "success" },
            { name: "Install, start and check the stack", conclusion: "failure" },
          ],
        },
        { name: "lint", conclusion: "success", html_url: "https://github.test/job/6", steps: [] },
      ],
    );
    await report(latest);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ title: TITLE, labels: ["ci", "needs-triage"] });
    const body = issues[0]?.body;
    expect(body).toContain(
      "- [fresh install](https://github.test/job/5): Install, start and check the stack",
    );
    expect(body).not.toContain("lint");
    expect(body).toContain("2 nights in a row, since 2026-12-02");
    expect(body).toContain(
      `https://github.test/OpenMapX/openmapx/compare/${passed.head_sha}...${first.head_sha}`,
    );
    expect(requests).toContainEqual(
      expect.objectContaining({ workflow_id: 7, event: "schedule", status: "completed" }),
    );
  });

  it("refreshes the open issue on the next failure", async () => {
    const latest = night(3, "failure");
    const { issues, comments, report } = repository([night(2, "failure"), latest], [opened()]);
    await report(latest);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.body).toContain(latest.html_url);
    expect(comments).toEqual([]);
  });

  it("closes the issue when the run passes again", async () => {
    const latest = night(2, "success");
    const { issues, comments, report } = repository([night(1, "failure"), latest], [opened()]);
    await report(latest);
    expect(issues[0]).toMatchObject({ state: "closed", state_reason: "completed" });
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      issue_number: 1,
      body: expect.stringContaining(latest.html_url),
    });
  });

  it("does nothing when a run passes and no issue is open", async () => {
    const { issues, comments, report } = repository([night(1, "success")]);
    await report(night(1, "success"));
    expect(issues).toEqual([]);
    expect(comments).toEqual([]);
  });

  // GitHub ends a job that runs too long as cancelled, and a workflow that
  // cannot start has no jobs at all. Neither night tested anything.
  it.each(["cancelled", "timed_out", "startup_failure"])("reports a %s run", async (conclusion) => {
    const { issues, report } = repository([night(1, conclusion)]);
    await report(night(1, conclusion));
    expect(issues).toHaveLength(1);
    expect(issues[0]?.body).toContain("no failed job");
  });

  it.each(["success", "failure"])(
    "ignores the re-run of an older night that ends in %s",
    async (conclusion) => {
      const { issues, comments, report } = repository(
        [night(1, conclusion), night(2, "failure")],
        [opened()],
      );
      await report(night(1, conclusion));
      expect(issues).toEqual([opened()]);
      expect(comments).toEqual([]);
    },
  );

  it("leaves issues alone that it did not open", async () => {
    const others = [
      opened({ user: { login: "someone" } }),
      opened({ number: 2, title: "Update smoke: nightly run is failing" }),
      opened({ number: 3, pull_request: {} }),
    ];
    const { issues, comments, report } = repository([night(1, "success")], others);
    await report(night(1, "success"));
    expect(issues.map((issue) => issue.state)).toEqual(["open", "open", "open"]);
    expect(comments).toEqual([]);
  });
});

describe("nightly failure workflow", () => {
  const workflow = read("nightly-failure-issue.yml");
  const job = workflow.jobs.report;

  it("covers every workflow that runs each night", () => {
    const nightly = readdirSync(directory)
      // The daily CI run repeats what each merge ran, and a newer merge cancels it.
      .filter((file) => file.endsWith(".yml") && file !== "ci.yml")
      .map(read)
      .filter(({ on }) =>
        on.schedule?.some(({ cron }: { cron: string }) => /^\S+ \S+ \* \* \*$/.test(cron)),
      )
      .map(({ name }) => name);
    expect(nightly).toContain("Install smoke");
    expect(workflow.on.workflow_run.workflows.toSorted()).toEqual(nightly.toSorted());
  });

  it("reports scheduled runs only, with no more access than it needs", () => {
    expect(Object.keys(workflow.on)).toEqual(["workflow_run"]);
    expect(workflow.on.workflow_run.types).toEqual(["completed"]);
    expect(job.if).toBe("github.event.workflow_run.event == 'schedule'");
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(job.permissions).toEqual({ actions: "read", contents: "read", issues: "write" });
  });

  it("checks out the default branch and not the commit of the finished run", () => {
    const checkout = job.steps[0];
    expect(checkout.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
    expect(checkout.with).toEqual({ "persist-credentials": false });
  });
});
