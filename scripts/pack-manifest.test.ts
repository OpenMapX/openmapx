import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { transformPackedManifest } from "./pack-manifest.mjs";

const LEDGER = new Set(["@openmapx/extension-contracts", "@openmapx/integration-sdk"]);
const manifest = {
  name: "@openmapx/integration-sdk",
  dependencies: {
    "@openmapx/core": "workspace:^",
    "@openmapx/extension-contracts": "workspace:^",
    zod: "^4.6.7",
  },
  optionalDependencies: { "@openmapx/mobility-core": "workspace:^" },
  devDependencies: { "@openmapx/core": "workspace:^" },
};
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function packageDir(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "openmapx-pack-manifest-"));
  dirs.push(dir);
  writeFileSync(join(dir, "package.json"), source);
  writeFileSync(
    join(dir, "ledger.json"),
    JSON.stringify({ packages: [...LEDGER].map((name) => ({ name })) }),
  );
  return dir;
}
function run(mode: string, dir: string) {
  return execFileSync(process.execPath, [resolve(import.meta.dirname, "pack-manifest.mjs"), mode], {
    cwd: dir,
    env: { ...process.env, OPENMAPX_PUBLIC_PACKAGES: join(dir, "ledger.json") },
    stdio: "pipe",
  });
}
it("drops private workspace packages from the dependencies a consumer installs", () => {
  expect(transformPackedManifest(manifest, LEDGER)).toEqual({
    name: "@openmapx/integration-sdk",
    dependencies: { "@openmapx/extension-contracts": "workspace:^", zod: "^4.6.7" },
    devDependencies: { "@openmapx/core": "workspace:^" },
  });
  expect(manifest.dependencies["@openmapx/core"]).toBe("workspace:^");
});
it("restores the source manifest byte for byte", () => {
  const dir = packageDir(`${JSON.stringify(manifest, null, 2)}\n`);
  const before = readFileSync(join(dir, "package.json"));
  run("apply", dir);
  expect(
    JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).dependencies["@openmapx/core"],
  ).toBeUndefined();
  run("restore", dir);
  expect(readFileSync(join(dir, "package.json")).equals(before)).toBe(true);
  expect(existsSync(join(dir, "package.json.prepack"))).toBe(false);
  run("restore", dir);
  expect(readFileSync(join(dir, "package.json")).equals(before)).toBe(true);
});
it("refuses a second apply before a restore", () => {
  const dir = packageDir("{}\n");
  run("apply", dir);
  expect(() => run("apply", dir)).toThrow(/A previous pack was interrupted/);
  expect(readFileSync(join(dir, "package.json.prepack"), "utf8")).toBe("{}\n");
});
