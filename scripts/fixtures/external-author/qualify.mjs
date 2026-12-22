import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const id = "replay-observatory";
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const sha = (path, algorithm = "sha256", format = "hex") =>
  createHash(algorithm).update(readFileSync(path)).digest(format);

// The consumer's script-free install has populated its otherwise empty npm
// cache. Repeat installation offline in a sibling project with no parent deps.
export function qualifyExternalAuthor({ consumer, tarballs, env }) {
  const author = join(dirname(consumer), "author");
  mkdirSync(author);
  for (let parent = dirname(author); ; parent = dirname(parent)) {
    assert(
      !existsSync(join(parent, "node_modules")) && !existsSync(join(parent, "pnpm-workspace.yaml")),
      "Author must be outside any workspace or dependency tree",
    );
    if (parent === dirname(parent)) break;
  }
  const options = {
    cwd: author,
    env: { ...env, NODE_PATH: "", NODE_OPTIONS: "" },
    encoding: "utf8",
  };
  const run = (...args) => execFileSync(process.execPath, args, { ...options, stdio: "inherit" });
  for (const name of ["package.json", "package-lock.json"])
    copyFileSync(join(consumer, name), join(author, name));
  const lock = json(join(author, "package-lock.json"));
  const packages = [];
  for (const [name, path] of tarballs) {
    const entry = lock.packages[`node_modules/${name}`];
    const integrity = `sha512-${sha(path, "sha512", "base64")}`;
    assert.equal(entry.integrity, integrity, `${name}: wrong candidate bytes`);
    assert.match(entry.resolved, /^file:/);
    assert.equal(
      realpathSync(resolve(realpathSync(author), entry.resolved.slice(5))),
      realpathSync(path),
      `${name}: not a local candidate`,
    );
    assert.deepEqual(
      Object.keys(lock.packages).filter((p) => p.endsWith(`node_modules/${name}`)),
      [`node_modules/${name}`],
    );
    packages.push({ name, version: entry.version, integrity });
  }
  console.log("External author candidates", JSON.stringify(packages));
  execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--offline"], {
    ...options,
    stdio: "inherit",
  });
  for (const { name, version } of packages) {
    const dir = join(author, "node_modules", name);
    assert.equal(realpathSync(dir), join(realpathSync(author), "node_modules", name));
    assert.equal(json(join(dir, "package.json")).version, version);
  }
  const cli = join(author, "node_modules/@openmapx/extension-cli/dist/cli.js");
  const compile = join(author, "node_modules/typescript/bin/tsc");
  const write = (path, data) =>
    writeFileSync(join(author, path), typeof data === "string" ? data : JSON.stringify(data));
  for (const dir of ["src/backend", "src/web", "strings", "messages", "migrations"])
    mkdirSync(join(author, dir), { recursive: true });
  for (const [file, target] of [
    ["backend.ts.template", "src/backend/index.ts"],
    ["panel.tsx.template", "src/web/index.tsx"],
    ["0001_init.sql", "migrations/0001_init.sql"],
    ["render.mjs.template", "render.mjs"],
  ])
    copyFileSync(join(import.meta.dirname, file), join(author, target));
  write("LICENSE", "SPDX-License-Identifier: CC0-1.0\nPublic domain test fixture.\n");
  for (const [language, unit] of [
    ["en", "Unit"],
    ["de", "Maßeinheit"],
  ]) {
    write(`messages/${language}.json`, { unit });
    write(`strings/${language}.json`, { name: "Observatory", description: unit });
  }
  write("tsconfig.json", {
    compilerOptions: {
      target: "ES2024",
      module: "ESNext",
      moduleResolution: "Bundler",
      types: ["node", "react", "geojson"],
      jsx: "react-jsx",
      strict: true,
      skipLibCheck: false,
      noEmit: true,
    },
    include: ["src"],
  });
  const manifest = {
    id,
    version: "1.0.0",
    author: "Replay",
    license: "CC0-1.0",
    platform: "1.0",
    webPlatform: "1.0",
    quality: "community",
    domains: ["knowledge"],
    configSchema: {
      type: "object",
      properties: {
        unit: { type: "string", title: "Unit", description: "Display unit", default: "km" },
      },
    },
    backend: { entry: "dist/backend/index.mjs", routes: true },
    frontend: { entry: "dist/web/index.mjs", panel: {} },
    database: { migrations: true },
    dataSources: [],
  };
  write("manifest.json", manifest);
  write("src/refused.d.ts", 'export type Broken = import("@openmapx/core").Place;');
  const failure = spawnSync(process.execPath, [compile, "--pretty", "false"], options);
  assert.notEqual(failure.status, 0);
  assert.match(failure.stdout, /TS2307: Cannot find module '@openmapx\/core'/);
  unlinkSync(join(author, "src/refused.d.ts"));
  run(compile);
  run(cli, "lint", ".");
  const releases = [];
  for (const version of ["1.0.0", "1.0.1"]) {
    if (version === "1.0.1")
      write(
        "migrations/0002_title_index.sql",
        "CREATE INDEX item_title ON ext_replay_observatory.item (title);\n",
      );
    write("manifest.json", { ...manifest, version });
    run(cli, "build", ".");
    run(cli, "validate", ".");
    const archive = `${version}.tar.gz`;
    run(cli, "package", ".", "--out", archive);
    run(cli, "check-install", archive);
    const extension = {
      id: "replay-publisher",
      name: "Replay",
      version,
      platform: "1.0",
      webPlatform: "1.0",
      integrations: [
        { id, artifact: `https://fixture.invalid/${archive}`, sha256: sha(join(author, archive)) },
      ],
      config: [
        { key: "unit", default: "m", targets: [{ component: `integration:${id}`, key: "unit" }] },
      ],
    };
    write("source.json", extension);
    run(cli, "bundle", "--input", "source.json", "--out", `${version}.json`);
    run(cli, "validate", `${version}.json`, "--kind", "extension");
    releases.push(extension);
  }
  for (const override of [
    { webPlatform: "2.0" },
    { platform: "2.0" },
    { config: [{ key: "unit", targets: [{ component: "service:foreign", key: "unit" }] }] },
  ]) {
    write("invalid.json", { ...releases[0], ...override });
    const rejected = spawnSync(
      process.execPath,
      [cli, "validate", "invalid.json", "--kind", "extension"],
      options,
    );
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr + rejected.stdout, /protocol|platform|service:foreign|target/i);
  }
  run(
    "render.mjs",
    join(author, "dist/web/index.mjs"),
    join(author, "messages/de.json"),
    JSON.stringify({
      record: { title: "Observatory", contributors: [{ attributionText: "Fixture archive 1" }] },
      unit: "km",
    }),
  );
  return author;
}
