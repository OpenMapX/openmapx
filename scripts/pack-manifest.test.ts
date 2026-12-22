import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, onTestFinished } from "vitest";
import { bundledWorkspaceInputs } from "./check-release-information.mjs";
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
it("stages a publishable manifest without changing source bytes", () => {
  const dir = packageDir(
    `${JSON.stringify({ ...manifest, files: ["dist", "LICENSE"], publishConfig: { directory: ".publish" } }, null, 2)}\n`,
  );
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist/index.js"), "export const value = 1;");
  writeFileSync(join(dir, "LICENSE"), "Licence text");
  writeFileSync(join(dir, "README.md"), "Install the SDK");
  const before = readFileSync(join(dir, "package.json"));
  run("stage", dir);
  expect(readFileSync(join(dir, "package.json"))).toEqual(before);
  expect(existsSync(join(dir, "package.json.prepack"))).toBe(false);
  const staged = JSON.parse(readFileSync(join(dir, ".publish/package.json"), "utf8"));
  expect(staged.dependencies).toEqual({
    "@openmapx/extension-contracts": "workspace:^",
    zod: "^4.6.7",
  });
  expect(staged.publishConfig.directory).toBeUndefined();
  expect(staged.scripts).toBeUndefined();
  expect(readFileSync(join(dir, ".publish/dist/index.js"), "utf8")).toContain("value = 1");
  expect(readFileSync(join(dir, ".publish/README.md"), "utf8")).toBe("Install the SDK");
});
function packFixture(hold = false) {
  const dir = packageDir("{}");
  writeFileSync(join(dir, "LICENSE"), "License");
  const script = resolve(import.meta.dirname, "pack-manifest.mjs");
  const source = `${JSON.stringify(
    {
      name: "pack-fixture",
      version: "1.0.0",
      files: ["LICENSE"],
      dependencies: { "@openmapx/core": "workspace:^" },
      publishConfig: { directory: ".publish" },
      scripts: {
        prepack: `node ${JSON.stringify(script)} stage${hold ? " && exec node hold.cjs" : ""}`,
      },
    },
    null,
    2,
  )}\n`;
  writeFileSync(join(dir, "package.json"), source);
  writeFileSync(join(dir, "README.md"), "Fixture");
  return {
    dir,
    source,
    env: { ...process.env, OPENMAPX_PUBLIC_PACKAGES: join(dir, "ledger.json") },
  };
}
it("keeps source bytes when pnpm pack fails after staging", () => {
  const { dir, source, env } = packFixture();
  writeFileSync(join(dir, "missing"), "not a directory");
  expect(() =>
    execFileSync("pnpm", ["pack", "--out", join(dir, "missing/out.tgz")], {
      cwd: dir,
      env,
      stdio: "pipe",
    }),
  ).toThrow();
  expect(existsSync(join(dir, ".publish/package.json"))).toBe(true);
  expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(source);
  expect(existsSync(join(dir, "package.json.prepack"))).toBe(false);
});
it.each(["SIGINT", "SIGTERM"] as const)(
  "keeps source bytes when a staged pack receives %s",
  async (signal) => {
    const { dir, source, env } = packFixture(true);
    // Only the holder can confirm the shell has finished handing off prepack.
    writeFileSync(
      join(dir, "hold.cjs"),
      `const fs = require("node:fs");
       setInterval(() => {}, 1000);
       fs.writeFileSync(".ready.tmp", "");
       fs.renameSync(".ready.tmp", ".ready");`,
    );
    const ready = Promise.withResolvers<void>();
    const watcher = watch(dir, () => {
      if (existsSync(join(dir, ".ready"))) ready.resolve();
    });
    watcher.on("error", ready.reject);
    const child = spawn("pnpm", ["pack", "--out", join(dir, "out.tgz")], {
      cwd: dir,
      env,
      detached: true,
      stdio: "ignore",
    });
    const closed = once(child, "exit");
    onTestFinished(() => {
      watcher.close();
      if (child.exitCode === null && child.signalCode === null && child.pid)
        process.kill(-child.pid, "SIGKILL");
    });
    expect(await Promise.race([ready.promise, closed])).toBeUndefined();
    const staged = readFileSync(join(dir, ".publish/package.json"), "utf8");
    expect(staged).not.toBe(source);
    expect(JSON.parse(staged).dependencies).toBeUndefined();
    if (!child.pid) throw new Error("pack did not start");
    process.kill(-child.pid, signal);
    const [code, received] = await closed;
    expect(received ?? code).toBeOneOf([signal, 1, signal === "SIGINT" ? 130 : 143]);
    expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(source);
    expect(existsSync(join(dir, "package.json.prepack"))).toBe(false);
  },
);

it("tracks private SDK inputs in the bundling ledger without shipping private links", () => {
  const directory = "packages/integration-sdk";
  const source = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "..", directory, "package.json"), "utf8"),
  );
  const { packages } = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "public-packages.json"), "utf8"),
  );
  const privateInputs = [
    "air-quality",
    "core",
    "integration-framework",
    "mobility-core",
    "place-ids",
    "provider-kit",
  ].map((name) => `@openmapx/${name}`);
  expect(
    bundledWorkspaceInputs(packages, directory, {
      devDependencies: Object.fromEntries(privateInputs.map((name) => [name, "workspace:^"])),
    }),
  ).toEqual(privateInputs);
  expect(bundledWorkspaceInputs(packages, directory, source)).toEqual(privateInputs);
  expect(Object.keys(source.dependencies)).toEqual(["@openmapx/extension-contracts", "zod"]);
  const packed = transformPackedManifest(source, LEDGER);
  for (const name of privateInputs) expect(JSON.stringify(packed)).not.toContain(name);
});
