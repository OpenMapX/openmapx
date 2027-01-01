import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateArtifacts, writeOrCheckArtifacts } from "./codegen.mjs";

const schema = "packages/core/src/conditions-administration/schema";
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("conditions administration client generation", () => {
  it("is deterministic, current and validates every answer", async () => {
    const [first, second] = [await generateArtifacts(), await generateArtifacts()];
    expect(first).toEqual(second);
    await writeOrCheckArtifacts(first, { check: true });
    const client = first.find((file) => file.filename === "client.ts")?.content ?? "";
    expect(client.match(/return conditionsAdministrationRequest</g)).toHaveLength(23);
    expect(client.match(/schema: /g)).toHaveLength(23);
    expect(client).not.toMatch(/await fetch\(/);
  }, 90_000);

  it("closes requests and leaves answers open to new fields", async () => {
    const files = await generateArtifacts();
    const model = (name: string) =>
      files.find((file) => file.filename === `models/${name}.zod.ts`)?.content ?? "";
    expect(model("applyChangeRequest")).not.toMatch(/zod\s*\.object\(/);
    expect(model("applyChangeRequest")).toMatch(/zod\.strictObject\(/);
    expect(model("instanceStatus")).not.toContain("strictObject");
  }, 90_000);

  it("opens the codes that come with a text, and no others", async () => {
    const { InstanceStatus } = await import(
      "../../packages/core/src/conditions-administration/generated/models"
    );
    const { status } = await import(
      "../../packages/core/src/conditions-administration/testing/fixtures"
    );
    const problem = (code: string) =>
      InstanceStatus.shape.roles.safeParse([
        { ...status.roles[0], problems: { "nl-ndw-flow": { code, message: "why" } } },
      ]).success;
    expect([problem("version"), problem("later")]).toEqual([true, true]);
    const outcome = (lastOutcome: string) =>
      InstanceStatus.shape.feeds.safeParse([
        { id: "a", role: "primary", approved: true, data: { lastOutcome } },
      ]).success;
    expect([outcome("held"), outcome("later")]).toEqual([true, false]);
  });

  it("refuses changed bytes, other operations and open requests", async () => {
    const source = await readFile(join(schema, "admin.openapi.json"), "utf8");
    const directory = await mkdtemp(join(tmpdir(), "conditions-administration-"));
    directories.push(directory);
    const path = join(directory, "schema.json");
    await writeFile(path, `${source}\n`);
    await expect(generateArtifacts({ inputPath: path })).rejects.toThrow(/SHA-256/);

    const renamed = JSON.parse(source);
    renamed.paths["/admin/v1/status"].get.operationId = "other";
    await expect(generateArtifacts({ document: renamed })).rejects.toThrow(/other operations/);

    const open = JSON.parse(source);
    const deny = open.paths["/admin/v1/deny"].post.requestBody.content["application/json"].schema;
    delete deny.additionalProperties;
    await expect(generateArtifacts({ document: open })).rejects.toThrow(/unknown fields/);
  });

  it("names the revision and hash of the copy it generates from", async () => {
    const notice = await readFile(join(schema, "NOTICE.md"), "utf8");
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256")
      .update(await readFile(join(schema, "admin.openapi.json")))
      .digest("hex");
    expect(notice).toContain(hash);
    expect(notice).toMatch(/at commit `[0-9a-f]{40}`/);
  });
});
