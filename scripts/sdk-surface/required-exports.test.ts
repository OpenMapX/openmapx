import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { REPORTED_PACKAGES } from "../api-report.mjs";
import required from "./road-conditions-adapter-required.json";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

// The contracts package has no API report; its integration module is read from source.
const SOURCE_MODULES: Record<string, string> = {
  "@openmapx/extension-contracts/integration": "packages/extension-contracts/src/integration.ts",
};

interface ApiReport {
  entries: Record<string, Record<string, unknown>>;
}

function readJson<T>(...path: string[]): T {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, ...path), "utf8")) as T;
}

const reportsByPackage = new Map<string, ApiReport>(
  REPORTED_PACKAGES.map(({ directory }) => [
    readJson<{ name: string }>(directory, "package.json").name,
    readJson<ApiReport>(directory, "api-report.json"),
  ]),
);

function sourceModuleExports(file: string): Set<string> {
  const path = resolve(REPO_ROOT, file);
  const program = ts.createProgram([path], { noEmit: true, skipLibCheck: true, allowJs: false });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(path);
  const symbol = source && checker.getSymbolAtLocation(source);
  if (!symbol) throw new Error(`Cannot read the exports of ${file}`);
  return new Set(checker.getExportsOfModule(symbol).map((exported) => exported.getName()));
}

function exportedNamesOf(specifier: string): Set<string> {
  const sourceFile = SOURCE_MODULES[specifier];
  if (sourceFile) return sourceModuleExports(sourceFile);
  for (const [name, report] of reportsByPackage) {
    if (specifier !== name && !specifier.startsWith(`${name}/`)) continue;
    const subpath = specifier === name ? "." : `.${specifier.slice(name.length)}`;
    const entry = report.entries[subpath];
    if (!entry) throw new Error(`${name} has no entry point ${subpath} in its API report`);
    return new Set(Object.keys(entry));
  }
  throw new Error(`No API report or source module covers ${specifier}`);
}

describe("SDK surface of an installed road-conditions adapter", () => {
  it("lists names for every specifier it checks", () => {
    const entries = Object.entries(required);
    expect(entries.length).toBeGreaterThan(0);
    for (const [, names] of entries) expect(names.length).toBeGreaterThan(0);
  });

  it.each(Object.entries(required))(
    "%s exports every name an installed road-conditions adapter imports",
    (specifier, names) => {
      const exported = exportedNamesOf(specifier);
      expect(names.filter((name) => !exported.has(name))).toEqual([]);
    },
  );
});
