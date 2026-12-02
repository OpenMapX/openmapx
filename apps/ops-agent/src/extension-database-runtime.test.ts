import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OpsOperation, opsOperationFingerprint } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeRecordedRepository } from "../../../packages/core/src/services/__tests__/__fixtures__/recorded-repository";
import { testExecution } from "./__fixtures__/execution";
import { installExtensionDatabaseRuntime } from "./extension-database-runtime";
import { createUnavailableRuntime, dispatchOpsOperation } from "./runtime";

interface Call {
  file: string;
  args: readonly string[];
  options: { stdin?: string; timeout: number };
}

let root: string;
let infraDir: string;
let stateDir: string;
let calls: Call[];
let answers: Record<"inspect" | "provision" | "remove", string>;
/** Answers for the next calls of a verb, before `answers` applies again. */
let queued: Partial<Record<"inspect" | "provision" | "remove", string[]>>;
let failing: string | null;

const manifest = {
  id: "demo",
  name: "Demo",
  version: "1.0.0",
  platform: "1.0",
  quality: "community",
  container: {
    image: "ghcr.io/example/demo",
    tag: "1.0.0",
    digest: `sha256:${"a".repeat(64)}`,
    memory: "256m",
  },
  requests: {
    platformServices: ["postgis"],
    database: { roles: [{ name: "demo_writer", privileges: ["create-schema:demo"] }] },
  },
};

function rewriteRecord(input: { approvedGrants: Record<string, string[]> }): void {
  writeRecordedRepository(root, {
    extensionId: "demo-ext",
    services: [{ id: "demo", manifest }],
    approvedGrants: input.approvedGrants,
  });
}

function failNext(verb: string): void {
  failing = verb;
}

function runtime() {
  const instance = createUnavailableRuntime();
  installExtensionDatabaseRuntime(instance, {
    rootDir: root,
    infraDir,
    uid: process.geteuid?.() ?? 0,
    execFile: async (file, args, options) => {
      calls.push({ file, args, options });
      const verb = args[args.indexOf("/usr/local/bin/openmapx-extension-roles") + 1] as
        | "inspect"
        | "provision"
        | "remove";
      if (failing === verb) {
        failing = null;
        throw new Error("Contained process failed");
      }
      return { stdout: queued[verb]?.shift() ?? answers[verb], stderr: "" };
    },
  });
  return instance;
}

function run<K extends "extensionDatabase.provision" | "extensionDatabase.remove">(
  operation: Extract<OpsOperation, { kind: K }>,
) {
  return dispatchOpsOperation(runtime(), operation, {
    execution: testExecution(),
    signal: new AbortController().signal,
    emitLog() {},
    claim: {
      operation,
      fingerprint: opsOperationFingerprint(operation),
      source: "registry",
      capability: { revisionId: "registry-v1", values: {} },
    },
  });
}

const provision = () => run({ kind: "extensionDatabase.provision", extensionId: "demo-ext" });
const remove = (request: { extensionId: string; roles?: string[] }) =>
  run({ kind: "extensionDatabase.remove", ...request });
const lastStdin = () =>
  calls.filter((call) => call.options.stdin !== undefined).at(-1)?.options.stdin;
const SCRAM_VERIFIER =
  /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=\n$/;
/** The password the helper last received a verifier of, as the state file holds it. */
function passwordBehindLastStdin(): string {
  const verifier = lastStdin() ?? "";
  expect(verifier).toMatch(SCRAM_VERIFIER);
  const { password } = JSON.parse(
    readFileSync(join(stateDir, "extension-database", "demo_writer.json"), "utf8"),
  ) as { password: string };
  const salt = Buffer.from(verifier.split("$")[1]?.split(":")[1] ?? "", "base64");
  expect(`${services.scramSha256Verifier(password, salt)}\n`).toBe(verifier);
  return password;
}
async function provisioned(): Promise<void> {
  answers.inspect = "absent\n";
  answers.provision = "created\n";
  await provision();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-extension-database-"));
  infraDir = join(root, "infra", "docker");
  stateDir = services.agentStatePaths(infraDir).directory;
  calls = [];
  answers = { inspect: "absent\n", provision: "created\n", remove: "removed\n" };
  queued = {};
  failing = null;
  rewriteRecord({ approvedGrants: { demo: ["database-role:demo_writer"] } });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("extension database runtime", () => {
  it("provisions the approved roles through the fixed helper and never puts the password in argv", async () => {
    answers.inspect = "absent\n";
    answers.provision = "created\n";
    const result = await provision();
    expect(result).toEqual({
      roles: [{ name: "demo_writer", created: true, schemas: ["demo"] }],
      refused: [],
    });
    const call = calls.find((entry) => entry.args.includes("provision"));
    expect(call?.file).toBe("docker");
    expect(call?.args).toEqual([
      "exec",
      "-i",
      "openmapx-postgis",
      "/usr/local/bin/openmapx-extension-roles",
      "provision",
      "demo_writer",
      "demo-ext",
      "demo",
      "demo,extensions",
    ]);
    const password = passwordBehindLastStdin();
    expect(call?.options.stdin).not.toContain(password);
    expect(call?.options.timeout).toBe(30_000);
    expect(JSON.stringify([result, calls.map((entry) => entry.args)])).not.toContain(password);
    const inspect = calls.find((entry) => entry.args.includes("inspect"));
    expect(inspect?.args).toEqual([
      "exec",
      "openmapx-postgis",
      "/usr/local/bin/openmapx-extension-roles",
      "inspect",
      "demo_writer",
    ]);
    const file = join(stateDir, "extension-database", "demo_writer.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(
      expect.objectContaining({
        version: 1,
        role: "demo_writer",
        extensionId: "demo-ext",
        schemas: ["demo"],
        searchPath: ["demo", "extensions"],
      }),
    );
    expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("pending");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(stateDir, "extension-database")).mode & 0o777).toBe(0o700);
  });

  it("keeps the password when it provisions again and reports the role as existing", async () => {
    answers.inspect = "absent\n";
    answers.provision = "created\n";
    await provision();
    const first = passwordBehindLastStdin();
    answers.inspect = "tagged\nopenmapx:extension=demo-ext;schemas=demo\n";
    answers.provision = "updated\n";
    expect((await provision()).roles[0]?.created).toBe(false);
    expect(passwordBehindLastStdin()).toBe(first);
  });

  it("reports created again, with the same password, after a crash before completion", async () => {
    answers.inspect = "absent\n";
    failNext("provision");
    await expect(provision()).rejects.toThrow();
    const first = passwordBehindLastStdin();
    answers.inspect = "tagged\nopenmapx:extension=demo-ext;schemas=demo\n";
    answers.provision = "updated\n";
    expect((await provision()).roles[0]?.created).toBe(true);
    expect(passwordBehindLastStdin()).toBe(first);
  });

  it("adopts a role that carries this extension's tag and has no state file", async () => {
    answers.inspect = "tagged\nopenmapx:extension=demo-ext;schemas=demo\n";
    answers.provision = "updated\n";
    expect((await provision()).roles).toEqual([
      { name: "demo_writer", created: false, schemas: ["demo"] },
    ]);
    expect(existsSync(join(stateDir, "extension-database", "demo_writer.json"))).toBe(true);
  });

  it("skips a role whose grant the record does not approve", async () => {
    rewriteRecord({ approvedGrants: { demo: [] } });
    expect(await provision()).toEqual({ roles: [], refused: [] });
    expect(calls).toEqual([]);
  });

  it.each(["untagged\n", "tagged\nopenmapx:extension=other-ext;schemas=\n"])(
    "refuses, writes nothing and provisions nothing when inspect answers %j",
    async (answer) => {
      answers.inspect = answer;
      expect(await provision()).toEqual({
        roles: [],
        refused: [{ role: "demo_writer", reason: "foreign-owner" }],
      });
      expect(calls.some((entry) => entry.args.includes("provision"))).toBe(false);
      expect(existsSync(join(stateDir, "extension-database", "demo_writer.json"))).toBe(false);
    },
  );

  it("refuses a role the helper finds invalid", async () => {
    answers.inspect = "invalid\n";
    expect(await provision()).toEqual({
      roles: [],
      refused: [{ role: "demo_writer", reason: "invalid" }],
    });
  });

  it("fails on an answer the helper never gives", async () => {
    answers.inspect = "maybe\n";
    await expect(provision()).rejects.toThrow();
  });

  it("removes the roles its state names, and any role named explicitly", async () => {
    await provisioned();
    answers.remove = "removed\ndemo\n";
    await expect(remove({ extensionId: "other-ext" })).resolves.toEqual({
      removedRoles: [],
      removedSchemas: [],
      refused: [],
    });
    await expect(remove({ extensionId: "demo-ext" })).resolves.toEqual({
      removedRoles: ["demo_writer"],
      removedSchemas: ["demo"],
      refused: [],
    });
    expect(existsSync(join(stateDir, "extension-database", "demo_writer.json"))).toBe(false);
    const removal = calls.find((entry) => entry.args.includes("remove"));
    expect(removal?.args).toEqual([
      "exec",
      "openmapx-postgis",
      "/usr/local/bin/openmapx-extension-roles",
      "remove",
      "demo_writer",
      "demo-ext",
    ]);
    expect(removal?.options.timeout).toBe(9 * 60_000);
    answers.remove = "foreign\n";
    await expect(remove({ extensionId: "demo-ext", roles: ["stray_role"] })).resolves.toEqual({
      removedRoles: [],
      removedSchemas: [],
      refused: [{ role: "stray_role", reason: "foreign-owner" }],
    });
  });

  it("reports the roles it provisioned before a role was taken after inspection, and forgets only a password it made up", async () => {
    writeRecordedRepository(root, {
      extensionId: "demo-ext",
      services: [
        {
          id: "demo",
          manifest: {
            ...manifest,
            requests: {
              platformServices: ["postgis"],
              database: {
                roles: [
                  {
                    name: "demo_reader",
                    privileges: ["create-schema:demo_read"],
                    connectionKey: "READER_DATABASE_URL",
                  },
                  { name: "demo_writer", privileges: ["create-schema:demo"] },
                ],
              },
            },
          },
        },
      ],
      approvedGrants: { demo: ["database-role:demo_reader", "database-role:demo_writer"] },
    });
    queued.provision = ["created\n", "foreign\n"];
    expect(await provision()).toEqual({
      roles: [{ name: "demo_reader", created: true, schemas: ["demo_read"] }],
      refused: [{ role: "demo_writer", reason: "foreign-owner" }],
    });
    expect(existsSync(join(stateDir, "extension-database", "demo_reader.json"))).toBe(true);
    expect(existsSync(join(stateDir, "extension-database", "demo_writer.json"))).toBe(false);
  });

  it("keeps the password of an earlier attempt when a role is taken after inspection", async () => {
    failNext("provision");
    await expect(provision()).rejects.toThrow();
    const first = passwordBehindLastStdin();
    answers.provision = "foreign\n";
    expect(await provision()).toEqual({
      roles: [],
      refused: [{ role: "demo_writer", reason: "foreign-owner" }],
    });
    expect(passwordBehindLastStdin()).toBe(first);
  });

  it("never deletes another extension's state file when a role is named explicitly", async () => {
    await provisioned();
    answers.remove = "absent\n";
    await expect(remove({ extensionId: "other-ext", roles: ["demo_writer"] })).resolves.toEqual({
      removedRoles: [],
      removedSchemas: [],
      refused: [],
    });
    expect(existsSync(join(stateDir, "extension-database", "demo_writer.json"))).toBe(true);
  });

  it("removes an extension's roles past another role's unreadable state file", async () => {
    await provisioned();
    writeFileSync(join(stateDir, "extension-database", "zz_bad.json"), "{", { mode: 0o600 });
    answers.inspect = "tagged\nopenmapx:extension=other-ext;schemas=\n";
    answers.remove = "removed\ndemo\n";
    await expect(remove({ extensionId: "demo-ext" })).resolves.toEqual({
      removedRoles: ["demo_writer"],
      removedSchemas: ["demo"],
      refused: [],
    });
    expect(existsSync(join(stateDir, "extension-database", "zz_bad.json"))).toBe(true);
    expect(
      calls.filter((call) => call.args.includes("remove")).map((call) => call.args.at(-2)),
    ).toEqual(["demo_writer"]);
  });

  it("refuses only the role whose unreadable state the database tags for this extension", async () => {
    await provisioned();
    writeFileSync(join(stateDir, "extension-database", "zz_bad.json"), "{", { mode: 0o600 });
    answers.inspect = "tagged\nopenmapx:extension=demo-ext;schemas=zz\n";
    answers.remove = "removed\ndemo\n";
    await expect(remove({ extensionId: "demo-ext" })).resolves.toEqual({
      removedRoles: ["demo_writer"],
      removedSchemas: ["demo"],
      refused: [{ role: "zz_bad", reason: "invalid" }],
    });
    expect(existsSync(join(stateDir, "extension-database", "zz_bad.json"))).toBe(true);
  });

  it("reports a role whose removal ran out of lock wait as busy, and keeps its state", async () => {
    await provisioned();
    answers.remove = "busy\n";
    await expect(remove({ extensionId: "demo-ext" })).resolves.toEqual({
      removedRoles: [],
      removedSchemas: [],
      refused: [{ role: "demo_writer", reason: "busy" }],
    });
    expect(existsSync(join(stateDir, "extension-database", "demo_writer.json"))).toBe(true);
  });

  it("reports a role that still owns objects in another database, and keeps its state", async () => {
    await provisioned();
    answers.remove = "elsewhere\n";
    await expect(remove({ extensionId: "demo-ext" })).resolves.toEqual({
      removedRoles: [],
      removedSchemas: [],
      refused: [{ role: "demo_writer", reason: "elsewhere" }],
    });
    expect(existsSync(join(stateDir, "extension-database", "demo_writer.json"))).toBe(true);
  });

  it("forgets a role the database no longer has", async () => {
    await provisioned();
    answers.remove = "absent\n";
    await expect(remove({ extensionId: "demo-ext" })).resolves.toEqual({
      removedRoles: [],
      removedSchemas: [],
      refused: [],
    });
    expect(existsSync(join(stateDir, "extension-database", "demo_writer.json"))).toBe(false);
  });
});
