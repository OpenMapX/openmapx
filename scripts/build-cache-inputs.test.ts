import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const turbo = resolve(
  dirname(createRequire(import.meta.url).resolve("turbo/package.json")),
  "bin/turbo",
);
function graph(id: string, tasks: string[] = ["build", "build:deploy"], cwd = root) {
  const result = JSON.parse(
    execFileSync(process.execPath, [turbo, "run", ...tasks, "--dry=json"], {
      cwd,
      env: { ...process.env, SW_BUILD_ID: id, TURBO_TELEMETRY_DISABLED: "1" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 8 * 1024 * 1024,
    }),
  );
  return new Map<string, string>(
    result.tasks.map((task: { taskId: string; hash: string }) => [task.taskId, task.hash]),
  );
}
/** The workspace package directories `pnpm-workspace.yaml` lists. */
function workspaceDirectories(): string[] {
  const manifest = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
  const block = manifest.split(/^packages:\s*$/m)[1]?.split(/^\S/m)[0] ?? "";
  const patterns = [...block.matchAll(/^\s+-\s+"?([^"\n]+?)"?\s*$/gm)].map((match) => match[1]);
  expect(patterns.length).toBeGreaterThan(0);
  return patterns.flatMap((pattern) => {
    if (!pattern?.endsWith("/*")) return pattern ? [pattern] : [];
    const parent = pattern.slice(0, -2);
    return readdirSync(join(root, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${parent}/${entry.name}`);
  });
}

/**
 * A copy of the repository's task graph without its sources: the root and
 * every workspace package's `package.json` and `turbo.json`, the lockfile and
 * the global dependencies. Turbo computes the same tasks from it, so a probe
 * written into the copy tests the real cache inputs without
 * putting a file into the real folder that other tests walk at the same time.
 */
function taskGraphCopy(): string {
  const copy = mkdtempSync(join(tmpdir(), "openmapx-cache-inputs-"));
  const files = ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "turbo.json"];
  const globalDependencies = (
    JSON.parse(readFileSync(join(root, "turbo.json"), "utf8")) as { globalDependencies?: string[] }
  ).globalDependencies;
  files.push(...(globalDependencies ?? []));
  for (const directory of workspaceDirectories()) {
    files.push(`${directory}/package.json`, `${directory}/turbo.json`);
  }
  for (const file of files) {
    if (!existsSync(join(root, file))) continue;
    mkdirSync(dirname(join(copy, file)), { recursive: true });
    copyFileSync(join(root, file), join(copy, file));
  }
  mkdirSync(join(copy, "integrations"), { recursive: true });
  return copy;
}

describe("service-worker identity cache isolation", () => {
  it("computes the repository's own task graph from the copy", () => {
    const copy = taskGraphCopy();
    try {
      const tasks = (directory: string) =>
        [...graph("same-deployment", ["build", "build:deploy"], directory).keys()].sort();
      expect(tasks(copy)).toEqual(tasks(root));
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it("invalidates Next compilation for integration sources outside the web workspace", () => {
    const copy = taskGraphCopy();
    const probe = join(copy, "integrations/probe.ts");
    try {
      writeFileSync(probe, "export const value = 1;\n");
      const first = graph("same-deployment", undefined, copy);
      writeFileSync(probe, "export const value = 2;\n");
      expect(first.get("@openmapx/web#build:app")).toBeTruthy();
      expect(graph("same-deployment", undefined, copy).get("@openmapx/web#build:app")).not.toBe(
        first.get("@openmapx/web#build:app"),
      );
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
  it("changes deployment output hashes without invalidating Next compilation or unrelated package builds", () => {
    const first = graph("deployment-one"),
      second = graph("deployment-two");
    expect(first.get("@openmapx/web#build:app")).toBeTruthy();
    expect(first.get("@openmapx/web#build:app")).toBe(second.get("@openmapx/web#build:app"));
    expect(first.get("@openmapx/web#build:deploy")).toBeTruthy();
    expect(first.get("@openmapx/web#build:deploy")).not.toBe(
      second.get("@openmapx/web#build:deploy"),
    );
    const others = [...first.keys()].filter(
      (key) => key.endsWith("#build") && !key.startsWith("@openmapx/web#"),
    );
    expect(others.length).toBeGreaterThan(0);
    for (const key of others) expect(first.get(key), key).toBe(second.get(key));
  });
});

describe("type-check cache inputs", () => {
  it.each([
    ["web", "integrations/probe.tsx"],
    ["cli", "apps/api/src/test/postgres-fixture.ts"],
    ["cli", "services/data-manager/src/jobs/publish-schema-swap.ts"],
    ["cli", "integrations/flights/types.ts"],
    ["cli", "packages/db-schema/src/data-manager.ts"],
  ])("invalidates %s when it compiles changes to %s", (workspace, source) => {
    const copy = taskGraphCopy();
    const probe = join(copy, source);
    const name = `@openmapx/${workspace}`;
    const hash = () =>
      graph("same-deployment", ["check-types", `--filter=${name}`], copy).get(
        `${name}#check-types`,
      );
    try {
      mkdirSync(dirname(probe), { recursive: true });
      writeFileSync(probe, "export const value = 1;\n");
      const first = hash();
      writeFileSync(probe, "export const value = 2;\n");
      expect(first).toBeTruthy();
      expect(hash()).not.toBe(first);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});
