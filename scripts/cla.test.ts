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
const statement = `I have read and agree to the OpenMapX CLA v3 (${digest.slice(0, 12)}).`;

describe("contributor agreement", () => {
  it("binds the signature statement and ledger to this repository's archived terms", () => {
    const archive =
      "https://github.com/OpenMapX/openmapx/blob/e1a1d7a218d15dac8ad9bd14ceda5230350df218/agreements/v3.md";
    expect(document.startsWith("# OpenMapX Individual Contributor License Agreement v3\n")).toBe(
      true,
    );
    expect(digest).toBe("5e86451923a3f23a0dc05c5241a2b0a13f238b32302ac809617f19ad0c43b25f");
    expect(document).toContain(
      "https://github.com/OpenMapX/openmapx/blob/fdd5aa538e2e10c2bdbd8bfe8f4fbbd62feba741/agreements/v2.md",
    );
    expect(assistant.with).toMatchObject({
      "path-to-document": archive,
      "path-to-signatures": `signatures/cla/v3-${digest}.json`,
      "custom-pr-sign-comment": statement,
      "custom-allsigned-prcomment": "OpenMapX CLA v3 check passed.",
      branch: "cla-signatures",
    });
    expect(contents("CONTRIBUTING.md")).toContain(archive);
    expect(contents("CONTRIBUTING.md")).toContain(`\n${statement}\n`);
  });

  it("verifies the live archive and ledger before the assistant can write", async () => {
    const guard = job.steps[1];
    expect(guard.if).toBe("github.event_name != 'merge_group'");
    expect(guard.uses).toMatch(/^actions\/github-script@[0-9a-f]{40}$/);
    const repo = { owner: "owner", repo: "project" };
    const signature = { repoId: 7, id: 8, comment_id: 9, pullRequestNo: 10 };
    const metadata = { version: 3, path: "agreements/v3.md", sha256: digest };
    const valid = { document: metadata, signedContributors: [signature] };
    const warnings: string[] = [];
    const notices: string[] = [];
    const verify = async (ledger: unknown, terms = document, action = "synchronize") => {
      const files = new Map([
        [metadata.path, terms],
        [assistant.with["path-to-signatures"], JSON.stringify(ledger)],
      ]);
      const getContent = async (request: { path: string }) => {
        expect(request).toEqual({ ...repo, ref: "cla-signatures", path: request.path });
        const content = files.get(request.path);
        if (!content) throw new Error("Missing file");
        return {
          data: {
            type: "file",
            encoding: "base64",
            content: Buffer.from(content).toString("base64"),
          },
        };
      };
      return runInNewContext(`(async () => { ${guard.with.script} })()`, {
        Buffer,
        require: (id: string) => {
          expect(id).toBe("node:crypto");
          return { createHash };
        },
        github: { rest: { repos: { getContent } } },
        context: { repo, payload: { action, repository: { id: 7 } } },
        core: { warning: (s: string) => warnings.push(s), notice: (s: string) => notices.push(s) },
      });
    };
    await verify({ ...valid, signedContributors: [] });
    expect(warnings).toEqual([]);
    await verify(valid, document, "reopened");
    expect(warnings).toEqual([expect.stringContaining("resubmission")]);
    expect(notices[0]).toContain("review suggestions");
    await expect(verify(undefined)).rejects.toThrow("Missing file");
    await expect(verify(valid, `${document}\n`)).rejects.toThrow("archive");
    for (const invalid of [
      { signedContributors: [] },
      { ...valid, document: { ...metadata, version: 2 } },
      { ...valid, document: { ...metadata, path: "agreements/v2.md" } },
      { ...valid, document: { ...metadata, sha256: "stale" } },
      { ...valid, signedContributors: {} },
      { ...valid, signedContributors: [{ ...signature, repoId: 11 }] },
      { ...valid, signedContributors: [{ ...signature, comment_id: null }] },
    ]) {
      await expect(verify(invalid)).rejects.toThrow("ledger");
    }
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
    expect(shouldRun("pull_request_target", { action: "reopened" })).toBe(true);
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
    expect(comment("I have read and agree to the OpenMapX CLA v2 (970ddc282f9c).")).toBe(false);
    expect(comment("I have read and agree to the OpenMapX CLA v3 (24259520e010).")).toBe(false);
    expect(comment(statement.replace("v3", "v2"))).toBe(false);
    expect(comment(statement.replace(digest.slice(0, 12), "000000000000"))).toBe(false);
    expect(comment("unrelated")).toBe(false);
    expect(permissions).toEqual({ contents: "read" });
    expect(job.name).toBe("check / record signature");
    expect(job.steps).toHaveLength(3);
    expect(job.steps[0].if).toBe("github.event_name == 'merge_group'");
    expect(assistant["continue-on-error"]).toBeUndefined();
    expect(job.steps[1]["continue-on-error"]).toBeUndefined();
    expect(assistant.if).toBe("github.event_name != 'merge_group'");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Literal GitHub Actions expression.
    expect(assistant.env).toEqual({ GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}" });
    expect(assistant.uses).toMatch(/^OpenMapX\/cla-assistant-action@[0-9a-f]{40}$/);
  });
});
