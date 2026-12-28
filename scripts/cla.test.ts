import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const contents = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const { jobs, on, permissions } = parse(contents(".github/workflows/cla.yml"));
const job = jobs.cla;
const assistant = job.steps.at(-1);
const document = contents("CLA.md");
const digest = createHash("sha256").update(document).digest("hex");
const statement = `I have read and agree to the OpenMapX CLA v2 (${digest.slice(0, 12)}).`;

describe("contributor agreement", () => {
  it("binds the signature statement and ledger to this repository's archived terms", () => {
    const archive =
      "https://github.com/OpenMapX/openmapx/blob/fdd5aa538e2e10c2bdbd8bfe8f4fbbd62feba741/agreements/v2.md";
    expect(document.startsWith("# OpenMapX Individual Contributor License Agreement v2\n")).toBe(
      true,
    );
    expect(assistant.with).toMatchObject({
      "path-to-document": archive,
      "path-to-signatures": `signatures/cla/v2-${digest}.json`,
      "custom-pr-sign-comment": statement,
      branch: "cla-signatures",
    });
    expect(contents("CONTRIBUTING.md")).toContain(archive);
    expect(contents("CONTRIBUTING.md")).toContain(`\n${statement}\n`);
  });

  it("runs the privileged job only for PRs, queue reports and relevant PR comments", () => {
    expect(on).toEqual({
      pull_request_target: { types: ["opened", "reopened", "synchronize", "closed"] },
      issue_comment: { types: ["created"] },
      merge_group: { types: ["checks_requested"] },
    });
    const shouldRun = (eventName: string, event: object) =>
      Boolean(
        runInNewContext(job.if, {
          github: { event_name: eventName, event: { issue: {}, ...event } },
        }),
      );
    const comment = (body: string, onPr = true) =>
      shouldRun("issue_comment", {
        issue: onPr ? { pull_request: {} } : {},
        comment: { body },
      });
    expect(shouldRun("pull_request_target", { action: "opened" })).toBe(true);
    for (const merged of [false, true]) {
      expect(shouldRun("pull_request_target", { action: "closed", pull_request: { merged } })).toBe(
        merged,
      );
    }
    expect(shouldRun("merge_group", {})).toBe(true);
    expect(comment(statement)).toBe(true);
    expect(comment("recheck")).toBe(true);
    expect(comment(statement, false)).toBe(false);
    expect(comment("recheck", false)).toBe(false);
    expect(comment("I have read the CLA Document and I hereby sign the CLA")).toBe(false);
    expect(comment("unrelated")).toBe(false);
    expect(permissions).toEqual({ contents: "read" });
    expect(job.name).toBe("check / record signature");
    expect(job.steps).toHaveLength(2);
    expect(job.steps[0].if).toBe("github.event_name == 'merge_group'");
    expect(assistant.if).toBe("github.event_name != 'merge_group'");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Literal GitHub Actions expression.
    expect(assistant.env).toEqual({ GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}" });
    expect(assistant.uses).toMatch(/^OpenMapX\/cla-assistant-action@[0-9a-f]{40}$/);
  });
});
