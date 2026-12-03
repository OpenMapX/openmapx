import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentStatePaths } from "../agent-state";
import {
  type ExtensionRoleHelper,
  provisionExtensionDatabaseRoles,
  scramSha256Verifier,
} from "../extension-database-provisioning";
import { writeRecordedRepository } from "./__fixtures__/recorded-repository";

const SCRAM_VERIFIER =
  /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=\n$/;

let root: string;
let infraDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-extension-roles-"));
  infraDir = join(root, "infra", "docker");
  writeRecordedRepository(root, {
    extensionId: "demo-ext",
    services: [
      {
        id: "demo",
        manifest: {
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
        },
      },
    ],
    approvedGrants: { demo: ["database-role:demo_writer"] },
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("provisionExtensionDatabaseRoles", () => {
  it("provisions through any helper, as the agent and the host CLI do", async () => {
    const runs: Array<{ args: readonly string[]; stdin?: string }> = [];
    const helper: ExtensionRoleHelper = {
      run: async (args, options) => {
        runs.push({ args, stdin: options?.stdin });
        return args[0] === "inspect" ? "absent\n" : "created\n";
      },
    };
    await expect(provisionExtensionDatabaseRoles(infraDir, "demo-ext", helper)).resolves.toEqual({
      roles: [{ name: "demo_writer", created: true, schemas: ["demo"] }],
      refused: [],
    });
    expect(runs.map((run) => run.args)).toEqual([
      ["inspect", "demo_writer"],
      ["provision", "demo_writer", "demo-ext", "demo", "demo,extensions"],
    ]);
    const state = JSON.parse(
      readFileSync(join(agentStatePaths(infraDir).extensionDatabase, "demo_writer.json"), "utf8"),
    );
    expect(state).toEqual(
      expect.objectContaining({ role: "demo_writer", extensionId: "demo-ext" }),
    );
    // The helper receives the password's verifier, never the password.
    const verifier = runs[1]?.stdin ?? "";
    expect(verifier).toMatch(SCRAM_VERIFIER);
    expect(verifier).not.toContain(state.password);
    const salt = Buffer.from(verifier.split("$")[1]?.split(":")[1] ?? "", "base64");
    expect(`${scramSha256Verifier(state.password, salt)}\n`).toBe(verifier);
  });

  it("provisions nothing for an extension without recorded roles", async () => {
    const helper: ExtensionRoleHelper = { run: vi.fn() };
    await expect(provisionExtensionDatabaseRoles(infraDir, "other-ext", helper)).resolves.toEqual({
      roles: [],
      refused: [],
    });
    expect(helper.run).not.toHaveBeenCalled();
  });
});
