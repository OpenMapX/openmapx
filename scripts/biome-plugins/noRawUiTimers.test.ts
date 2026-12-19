import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const plugin = fileURLToPath(new URL("./noRawUiTimers.grit", import.meta.url));
const biome = fileURLToPath(new URL("../../node_modules/.bin/biome", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "raw-ui-timers-"));
writeFileSync(join(dir, "biome.json"), JSON.stringify({ plugins: [plugin] }));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function reportedLines(source: string): number[] {
  writeFileSync(join(dir, "fixture.tsx"), source);
  let output: string;
  try {
    output = execFileSync(biome, ["lint", "--reporter=json", "fixture.tsx"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    output = (error as { stdout: string }).stdout;
  }
  const report = JSON.parse(output) as {
    diagnostics: { category: string; location: { start: { line: number } } }[];
  };
  return report.diagnostics
    .filter((diagnostic) => diagnostic.category === "plugin")
    .map((diagnostic) => diagnostic.location.start.line);
}

describe("noRawUiTimers", () => {
  it("reports bare, window-qualified, and globalThis-qualified timers", () => {
    expect(
      reportedLines(`export function Demo() {
  setTimeout(() => {}, 100);
  window.setTimeout(() => {}, 100);
  globalThis.setInterval(() => {}, 1000);
  setInterval(() => {}, 1000);
  requestAnimationFrame(() => {});
  window.requestAnimationFrame(() => {});
}
`),
    ).toEqual([2, 3, 4, 5, 6, 7]);
  });

  it("allows managed hooks and non-global timer methods", () => {
    expect(
      reportedLines(`export function Demo() {
  const timer = useManagedTimeout();
  timer.schedule(() => {}, 100);
  clock.setTimeout(() => {}, 100);
}
`),
    ).toEqual([]);
  });

  it("honours a reasoned suppression", () => {
    expect(
      reportedLines(`export function Demo() {
  // biome-ignore lint/plugin/noRawUiTimers: intentional test
  setTimeout(() => {}, 100);
}
`),
    ).toEqual([]);
  });
});
