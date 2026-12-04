import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function check(declaration: string, names = ["Context"]) {
  const consumer = mkdtempSync(join(tmpdir(), "openmapx-sdk-types-"));
  roots.push(consumer);
  const sdk = join(consumer, "node_modules/@openmapx/integration-sdk");
  mkdirSync(sdk, { recursive: true });
  writeFileSync(join(consumer, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(sdk, "package.json"),
    JSON.stringify({
      name: "@openmapx/integration-sdk",
      type: "module",
      exports: { ".": { types: "./index.d.ts", import: "./index.js" } },
    }),
  );
  writeFileSync(join(sdk, "index.d.ts"), declaration);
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
      compiler: ${JSON.stringify(resolve("node_modules/typescript/bin/tsc"))},
      surfaceTypes: { ".": ${JSON.stringify(names)} },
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
