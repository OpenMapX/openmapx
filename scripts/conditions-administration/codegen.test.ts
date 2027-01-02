import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateArtifacts, writeOrCheckArtifacts } from "./codegen.mjs";
import { buildContract } from "./contract.mjs";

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
    expect(client.match(/return conditionsAdministrationRequest</g)).toHaveLength(24);
    expect(client.match(/schema: /g)).toHaveLength(24);
    expect(client).not.toMatch(/await fetch\(/);
  }, 90_000);

  it("closes requests and leaves answers open to new fields", async () => {
    const files = await generateArtifacts();
    const model = (name: string) =>
      files.find((file) => file.filename === `models/${name}.zod.ts`)?.content ?? "";
    expect(model("applyChangeRequest")).not.toMatch(/zod\s*\.object\(/);
    expect(model("applyChangeRequest")).toMatch(/zod\.strictObject\(/);
    for (const answer of ["instanceStatus", "decision", "changePreview", "configuration"])
      expect(model(answer)).not.toContain("strictObject");
    // What the host's own route takes is the same without who acts.
    for (const [request = "", body = ""] of [
      [model("denyFeedsRequest"), model("denyFeedsBody")],
      [model("applyChangeRequest"), model("applyChangeBody")],
    ]) {
      expect(request).toMatch(/\bactor:/);
      expect(body).not.toMatch(/\bactor:/);
      expect(body).toMatch(/\breason:/);
      expect(body).not.toMatch(/zod\s*\.object\(/);
    }
  }, 90_000);

  it("checks in the client what the document says a request may be", async () => {
    const { ApplyChangeRequest, PreviewChangeRequest, ResumeFeedsBody, SetCredentialsBody } =
      await import("../../packages/core/src/conditions-administration/generated/models");
    const configuration = { format: "openconditions-configuration/1", feeds: {} };
    const takes = (body: unknown) => PreviewChangeRequest.safeParse(body).success;
    expect([takes({ change: {} }), takes({ configuration })]).toEqual([true, true]);
    expect([takes({}), takes({ change: {}, configuration })]).toEqual([false, false]);
    // The names a request makes up as keys, at any depth and in either form.
    expect(takes({ change: { feeds: { "nl-ndw-flow": { cadence: { main: 60 } } } } })).toBe(true);
    expect(takes({ change: { feeds: { "NL ndw": {} } } })).toBe(false);
    expect(takes({ change: { feeds: { a: { cadence: { "a b": 60 } } } } })).toBe(false);
    expect(takes({ configuration: { ...configuration, feeds: { "../a": {} } } })).toBe(false);
    const expected = { revision: 1, digest: "a".repeat(64) };
    const who = { actor: "a", reason: "r" };
    expect(ApplyChangeRequest.safeParse({ change: {}, expected, ...who }).success).toBe(true);
    expect(ApplyChangeRequest.safeParse({ expected, ...who }).success).toBe(false);
    const seen = { version: 0, identity: 0 };
    const enters = (values: object, reason = "r") =>
      SetCredentialsBody.safeParse({ values, seen, reason }).success;
    expect([enters({ api_key: "x" }), enters({ "api key": "x" }), enters({}, "  ")]).toEqual([
      true,
      false,
      false,
    ]);
    expect(SetCredentialsBody.safeParse({ values: {}, reason: "r" }).success).toBe(false);
    expect(ResumeFeedsBody.safeParse({ feeds: [{ id: "a" }], reason: "r" }).success).toBe(false);
  });

  it("stops at a rule the client would leave unchecked", async () => {
    const source = JSON.parse(await readFile(join(schema, "admin.openapi.json"), "utf8"));
    type DenySchema = { properties: { ids: object; reason: object } };
    const deny = (change: (body: DenySchema) => void) => {
      const document = structuredClone(source);
      change(document.paths["/admin/v1/deny"].post.requestBody.content["application/json"].schema);
      return generateArtifacts({ document });
    };
    await expect(
      deny((body) => Object.assign(body.properties.ids, { contains: { const: "a" } })),
    ).rejects.toThrow(/did not generate/);
    await expect(
      deny((body) =>
        Object.assign(body.properties.reason, {
          type: "object",
          propertyNames: { type: "string", minLength: 2 },
          additionalProperties: {},
        }),
      ),
    ).rejects.toThrow(/restricts names/);
  }, 90_000);

  it("reads a value it does not know in every answer, but not where it decides something", async () => {
    const document = JSON.parse(await readFile(join(schema, "admin.openapi.json"), "utf8"));
    const lists = (value: unknown, where: string): string[] =>
      value === null || typeof value !== "object"
        ? []
        : [
            ...("enum" in value && Array.isArray(value.enum) ? [where] : []),
            ...Object.entries(value).flatMap(([key, entry]) => lists(entry, `${where}/${key}`)),
          ];
    const { components, paths } = buildContract(document);
    const answers = Object.entries(components.schemas).filter(
      ([name]) => !/(?:Request|Body)$/.test(name),
    );
    expect(answers.flatMap(([name, shape]) => lists(shape, name))).toEqual([
      "Attempt/properties/state",
      "Decision/properties/outcome",
    ]);
    type Operation = { responses: { 200: unknown } };
    const inline = Object.values(paths as Record<string, Record<string, Operation>>).flatMap(
      (path) => Object.values(path).flatMap(({ responses }) => lists(responses[200], "")),
    );
    expect(inline).toEqual([]);
    // A request still takes only what the service does.
    expect(lists(components.schemas.DenyFeedsRequest, "")).toHaveLength(1);

    const models = await import(
      "../../packages/core/src/conditions-administration/generated/models"
    );
    const { newer, NEWER, ...sample } = await import(
      "../../packages/core/src/conditions-administration/testing"
    );
    const decides = ["Decision.outcome", "Attempt.state"];
    const given = {
      InstanceStatus: { ...sample.status, recovery: sample.recovery },
      FeedView: sample.feeds[0],
      FeedDetail: sample.feedDetail("nl-ndw-events"),
      ChangePreview: sample.preview,
      Costs: { capacity: sample.capacity },
      Account: sample.accounts[0],
      Decision: sample.decisions[0],
      Attempt: { state: "decided", decision: sample.decisions[0] },
    } as const;
    for (const [name, answer] of Object.entries(given)) {
      const answerName = name as keyof typeof given;
      const read = models[answerName].safeParse(newer(answer, answerName, decides));
      expect(read.error, name).toBeUndefined();
      expect(JSON.stringify(read.data), name).toContain(NEWER);
    }
    expect(models.Decision.safeParse(newer(given.Decision, "Decision")).success).toBe(false);
    expect(models.Attempt.safeParse({ state: NEWER }).success).toBe(false);
    expect(models.PauseFeedsBody.safeParse({ ids: ["a"], reason: "r", more: 1 }).success).toBe(
      false,
    );
    expect(models.DenyFeedsBody.safeParse({ ids: ["a"], reason: "r", uses: [NEWER] }).success).toBe(
      false,
    );
  });

  it("stops when a list that decides something is gone", async () => {
    const document = JSON.parse(await readFile(join(schema, "admin.openapi.json"), "utf8"));
    delete document.components.schemas.Decision.properties.outcome.enum;
    expect(() => buildContract(document)).toThrow(/Decision\.outcome/);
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

  it("names the revision of the copy it generates from", async () => {
    const notice = await readFile(join(schema, "NOTICE.md"), "utf8");
    expect(notice).toMatch(/at commit `[0-9a-f]{40}`/);
  });
});
