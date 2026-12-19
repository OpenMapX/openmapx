import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const plugin = fileURLToPath(new URL("./noRawUseEffect.grit", import.meta.url));
const biome = fileURLToPath(new URL("../../node_modules/.bin/biome", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "raw-use-effect-"));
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

describe("noRawUseEffect", () => {
  it("reports bare and React-qualified useEffect calls", () => {
    expect(
      reportedLines(`import React, { useEffect } from "react";
export function Demo() {
  useEffect(() => {}, []);
  React.useEffect(() => {}, []);
  return null;
}
`),
    ).toEqual([3, 4]);
  });

  it("allows custom hooks and non-useEffect calls", () => {
    expect(
      reportedLines(`export function Demo() {
  useTimeout(() => {}, 100);
  useMapStyleEffect(() => {});
  return null;
}
`),
    ).toEqual([]);
  });

  it("honours a reasoned suppression", () => {
    expect(
      reportedLines(`import { useEffect } from "react";
export function Demo() {
  // biome-ignore lint/plugin/noRawUseEffect: deliberate bridge
  useEffect(() => {}, []);
  return null;
}
`),
    ).toEqual([]);
  });
});
