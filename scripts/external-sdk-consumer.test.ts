import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function check(
  declaration: string,
  options: {
    packageName?: string;
    value?: string;
    runtime?: string;
    testing?: boolean;
    reportExport?: boolean;
  } = {},
) {
  const consumer = mkdtempSync(join(tmpdir(), "openmapx-sdk-types-"));
  roots.push(consumer);
  const packageName = options.packageName ?? "@openmapx/integration-sdk";
  const sdk = join(consumer, "node_modules", packageName);
  mkdirSync(sdk, { recursive: true });
  writeFileSync(join(consumer, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(sdk, "package.json"),
    JSON.stringify({
      name: packageName,
      type: "module",
      exports: {
        ".": { types: "./index.d.ts", import: "./index.js" },
        ...(options.reportExport === false ? {} : { "./api-report.json": "./api-report.json" }),
      },
    }),
  );
  writeFileSync(join(sdk, "index.d.ts"), declaration);
  writeFileSync(join(sdk, "index.js"), options.runtime ?? "export {};");
  writeFileSync(join(sdk, "api-report.json"), "{}");
  const entry = {
    Context: { kind: "interface" },
    ...(options.value ? { [options.value]: { kind: "function" } } : {}),
  };
  const report = { entries: { ".": entry, ...(options.testing ? { "./testing": {} } : {}) } };
  const script = resolve(import.meta.dirname, "check-external-consumer.mjs");
  return () =>
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import { checkExternalConsumer } from ${JSON.stringify(script)};
    checkExternalConsumer({
      consumer: ${JSON.stringify(consumer)},
      compiler: ${JSON.stringify(resolve("node_modules/typescript/bin/tsc6"))},
      packageName: ${JSON.stringify(packageName)},
      report: ${JSON.stringify(report)},
      types: [],
    });
  `,
      ],
      { encoding: "utf8", stdio: "pipe" },
    );
}

it("checks named types from an installed SDK without workspace resolution", () => {
  expect(check("export interface Context { ready: boolean }\n")).not.toThrow();
});

it("refuses an exported type missing from the installed declarations", () => {
  expect(check("export interface Other {}\n")).toThrow(/TS2305.*Context/);
});

it("checks declarations instead of hiding a private workspace reference", () => {
  expect(check('export type Context = import("@openmapx/core").Internal;\n')).toThrow(
    /TS2307.*@openmapx\/core/,
  );
});
it.each([
  ["@openmapx/integration-sdk", "forecastTimeZone"],
  ["@openmapx/web-sdk", "formatRelativeTime"],
])("refuses a dropped recorded value in %s", (packageName, value) => {
  expect(check("export interface Context {}", { packageName, value })).toThrow(
    new RegExp(`TS2305.*${value}`),
  );
});
it("refuses a runtime export missing behind a valid declaration", () => {
  expect(
    check("export interface Context {}\nexport declare function value(): void;", {
      value: "value",
    }),
  ).toThrow(/does not provide an export named 'value'/);
});
it("refuses a dropped recorded web subpath", () => {
  expect(
    check("export interface Context {}", { packageName: "@openmapx/web-sdk", testing: true }),
  ).toThrow(/testing/);
});
it("requires the API report to resolve through package exports", () => {
  expect(check("export interface Context {}", { reportExport: false })).toThrow(/api-report.json/);
});
