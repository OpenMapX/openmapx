import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { failureMessage } from "../src/lib/output";

// Each case starts the real entry point, which compiles the whole CLI when nothing is cached.
vi.setConfig({ testTimeout: 60_000 });

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-cli-errors-"));
  mkdirSync(join(root, "infra/docker"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function openmapx(args: string[], env: Record<string, string> = {}) {
  return execa(
    resolve("packages/cli/node_modules/.bin/tsx"),
    [
      "--tsconfig",
      resolve("packages/cli/tsconfig.json"),
      resolve("packages/cli/src/index.ts"),
      ...args,
    ],
    { env: { OPENMAPX_ROOT_DIR: root, FORCE_COLOR: "0", ...env }, reject: false, timeout: 55_000 },
  );
}

it("prints the message of a failed command without source lines or a stack trace", async () => {
  const result = await openmapx(["control", "clear", "--lock", "nope"], { OPENMAPX_DEBUG: "0" });
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toBe("✗ Unknown lock nope");
});

it("adds the stack trace for a bug report with OPENMAPX_DEBUG", async () => {
  const result = await openmapx(["control", "clear", "--lock", "nope"], { OPENMAPX_DEBUG: "1" });
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toMatch(/^✗ Unknown lock nope\n/);
  expect(result.stderr).toMatch(/\n +at .*control\.ts/);
});

it("names the causes that the message does not repeat", () => {
  const cause = new Error("getaddrinfo EAI_AGAIN ghcr.io");
  expect(failureMessage(new Error("docker pull failed", { cause }))).toBe(
    "docker pull failed\nCaused by: getaddrinfo EAI_AGAIN ghcr.io",
  );
  expect(failureMessage(new Error(`Pull failed: ${cause.message}`, { cause }))).toBe(
    "Pull failed: getaddrinfo EAI_AGAIN ghcr.io",
  );
  expect(failureMessage("plain text")).toBe("plain text");
});
