import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { productionSources } from "../packages/core/src/__tests__/support/sourceScan";

const root = resolve(import.meta.dirname, "..");
const turbo = resolve(
  dirname(createRequire(import.meta.url).resolve("turbo/package.json")),
  "bin/turbo",
);
function graph(id: string, tasks: string[] = ["build", "build:deploy"]) {
  const result = JSON.parse(
    execFileSync(process.execPath, [turbo, "run", ...tasks, "--dry=json"], {
      cwd: root,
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
/**
 * A source file that lives in `integrations/` only while a test runs. Its name
 * marks it as test material, so scans of production sources that run at the
 * same time (they skip such names) never list a file that is gone by the time
 * they read it, while the cache inputs, which cover every integration source,
 * still see it.
 */
function integrationProbe(extension: "ts" | "tsx"): string {
  return resolve(root, `integrations/ci-cache-input-test-probe.${extension}`);
}
describe("service-worker identity cache isolation", () => {
  it("invalidates Next compilation for integration sources outside the web workspace", () => {
    const probe = integrationProbe("ts");
    try {
      writeFileSync(probe, "export const value = 1;\n");
      expect(productionSources(resolve(root, "integrations"))).not.toContain(probe);
      const first = graph("same-deployment");
      writeFileSync(probe, "export const value = 2;\n");
      expect(graph("same-deployment").get("@openmapx/web#build:app")).not.toBe(
        first.get("@openmapx/web#build:app"),
      );
    } finally {
      rmSync(probe, { force: true });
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

describe("web type-check cache inputs", () => {
  it("invalidates the web type check for integration sources it compiles from outside the workspace", () => {
    const probe = integrationProbe("tsx");
    const hash = () =>
      graph("same-deployment", ["check-types", "--filter=@openmapx/web"]).get(
        "@openmapx/web#check-types",
      );
    try {
      writeFileSync(probe, "export const value = 1;\n");
      const first = hash();
      writeFileSync(probe, "export const value = 2;\n");
      expect(first).toBeTruthy();
      expect(hash()).not.toBe(first);
    } finally {
      rmSync(probe, { force: true });
    }
  });
});
