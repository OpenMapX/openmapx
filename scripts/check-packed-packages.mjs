import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkExternalConsumer } from "./check-external-consumer.mjs";
import { qualifyExternalAuthor } from "./fixtures/external-author/qualify.mjs";
import { checkPackedPackage, suppliedTarballs } from "./packed-package-contract.mjs";
import { sdkConsumerPrograms } from "./sdk-consumer-programs.mjs";

const { values } = parseArgs({
  options: { tarball: { type: "string", multiple: true }, "installed-host": { type: "boolean" } },
});
const root = resolve(import.meta.dirname, "..");
const ledger = JSON.parse(
  readFileSync(join(root, "scripts/public-packages.json"), "utf8"),
).packages;
const ledgerNames = new Set(ledger.map((item) => item.name));
const candidates = suppliedTarballs(values.tarball ?? [], ledgerNames);
const supplied = [...candidates.values()];
for (const path of supplied)
  assert(
    lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink(),
    "Supplied candidate must be a regular tarball",
  );
const candidateHashes = supplied.map((path) =>
  createHash("sha512").update(readFileSync(path)).digest("hex"),
);
const work = mkdtempSync(join(tmpdir(), "openmapx-packed-packages-"));
const artifacts = join(work, "artifacts");
const consumer = join(work, "consumer");
const backendConsumer = join(work, "backend-consumer");
const env = {
  ...process.env,
  npm_config_cache: join(work, "npm-cache"),
  npm_config_update_notifier: "false",
};
function run(command, args, cwd = root) {
  return execFileSync(command, args, { cwd, env, stdio: "inherit" });
}
function runAsync(command, args, cwd = root) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} failed (${signal ?? code})`));
    });
  });
}
function capture(command, args, cwd = root) {
  return execFileSync(command, args, { cwd, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}
function checkTarball(file, name) {
  const paths = capture("tar", ["-tzf", file]).trim().split("\n");
  const directory = ledger.find((item) => item.name === name).directory;
  const report = join(root, directory, "api-report.json");
  checkPackedPackage({
    paths,
    name,
    ledgerNames,
    expectedVersion: JSON.parse(readFileSync(join(root, directory, "package.json"), "utf8"))
      .version,
    read: (path) => capture("tar", ["-xOf", file, path]),
    apiReport: existsSync(report) ? readFileSync(report, "utf8") : undefined,
  });
}
const sourceManifests = ledger.map((item) => {
  const path = join(root, item.directory, "package.json");
  assert(!existsSync(`${path}.prepack`), `${item.name}: interrupted previous pack`);
  return { path, bytes: readFileSync(path) };
});
try {
  mkdirSync(artifacts);
  mkdirSync(consumer);
  mkdirSync(backendConsumer);
  const tarballs = new Map();
  const packed = await Promise.allSettled(
    ledger.map(async (item) => {
      const path = join(artifacts, `${item.name.split("/")[1]}.tgz`);
      if (candidates.size) copyFileSync(candidates.get(item.name), path);
      else await runAsync("pnpm", ["--filter", item.name, "pack", "--out", path]);
      checkTarball(path, item.name);
      return [item.name, path];
    }),
  );
  for (const result of packed) {
    if (result.status === "rejected") throw result.reason;
    tarballs.set(...result.value);
  }
  const cliTarball = tarballs.get("@openmapx/extension-cli");
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({ name: "openmapx-package-smoke", private: true, type: "module" }),
  );
  const install = ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=true"];
  writeFileSync(
    join(backendConsumer, "package.json"),
    JSON.stringify({ name: "openmapx-backend-sdk-smoke", private: true, type: "module" }),
  );
  const installs = await Promise.allSettled([
    runAsync(
      "npm",
      [
        ...install,
        tarballs.get("@openmapx/extension-contracts"),
        tarballs.get("@openmapx/integration-sdk"),
      ],
      backendConsumer,
    ).then(() => {
      const webManifest = JSON.parse(
        readFileSync(join(root, "packages/web-sdk/package.json"), "utf8"),
      );
      for (const peer of Object.keys(webManifest.peerDependencies)) {
        assert(
          !existsSync(join(backendConsumer, "node_modules", peer)),
          `Backend SDK consumer must not install browser peer ${peer}`,
        );
      }
      const compiler = createRequire(import.meta.url).resolve("typescript/bin/tsc6");
      checkExternalConsumer({ consumer: backendConsumer, compiler });
    }),
    runAsync(
      "npm",
      [
        ...install,
        "--save-dev",
        ...tarballs.values(),
        "@types/react@^19.3.4",
        "@types/react-dom@^19.3.0",
        "@types/geojson@^7946.0.16",
        "vitest@^5.1.2",
        "typescript@^6.0.3",
      ],
      consumer,
    ),
  ]);
  for (const result of installs) if (result.status === "rejected") throw result.reason;
  const compiler = createRequire(import.meta.url).resolve("typescript/bin/tsc6");
  checkExternalConsumer({ consumer, compiler, packageName: "@openmapx/web-sdk" });
  writeFileSync(
    join(consumer, "smoke.mjs"),
    `
import assert from "node:assert/strict";
import { validateManifest } from "@openmapx/extension-contracts/integration";
import { validateServiceManifest } from "@openmapx/extension-contracts/service";
import { validateExtensionManifest } from "@openmapx/extension-contracts/extension";
import { validateArtifactMetadata } from "@openmapx/extension-contracts/artifact";
import { incompatibleRequirements, satisfiesPlatformVersion } from "@openmapx/extension-contracts/platform";
import { parseContributors } from "@openmapx/extension-contracts/contributors";
import { createAuthoringSchemas } from "@openmapx/extension-contracts/schemas";
assert(validateManifest({id:"demo",version:"1.0.0",platform:"1.0",domains:["knowledge"],quality:"community"},{firstParty:false}).valid);
assert(!validateManifest({id:"demo",domains:["knowledge"],quality:"community"},{firstParty:false}).valid);
assert(!validateServiceManifest({id:"bad"},{firstParty:false}).valid);
assert(!validateExtensionManifest({id:"empty",name:"Empty",version:"0.1.0",platform:"1.0"}).valid);
assert(validateArtifactMetadata({schemaVersion:1,id:"demo",platformVersion:"1.0",builtAt:"1970-01-01T00:00:00Z"},"demo","1.2").valid);
assert(!satisfiesPlatformVersion("bogus"));
assert.equal(incompatibleRequirements([{kind:"service",id:"demo",platform:"1.0"}]).length,0);
assert.deepEqual(parseContributors([]),[]);
assert.equal(createAuthoringSchemas().extension.type,"object");
for (const subpath of ["", "/identifiers", "/semver", "/media-hosts", "/capabilities", "/licensing", "/attribution", "/archive", "/grants"]) {
  await import("@openmapx/extension-contracts" + subpath);
}
for (const name of ["integration", "service", "extension", "artifact"]) {
  const { default: schema } = await import("@openmapx/extension-contracts/schemas/" + name + ".json", { with: { type: "json" } });
  assert.equal(schema.type, "object");
}
for (const name of ["@openmapx/integration-sdk", "@openmapx/web-sdk"]) {
  const { default: manifest } = await import(name + "/package.json", { with: { type: "json" } });
  for (const subpath of Object.keys(manifest.exports)) {
    if (subpath.endsWith(".json")) {
      await import(name + subpath.slice(1), { with: { type: "json" } });
    } else await import(name + subpath.slice(1));
  }
}
const { ProviderDeclinedError } = await import("@openmapx/integration-sdk/errors");
assert.equal(new ProviderDeclinedError("no-coverage").reason, "no-coverage");
const { defineWebIntegration } = await import("@openmapx/web-sdk");
assert.deepEqual(defineWebIntegration({}), {});
`,
  );
  run(process.execPath, [join(consumer, "smoke.mjs")], consumer);
  writeFileSync(
    join(consumer, "consumer.ts"),
    `
import { validateManifest, type IntegrationManifest } from "@openmapx/extension-contracts/integration";
import { validateServiceManifest, type ServiceManifest } from "@openmapx/extension-contracts/service";
import { validateExtensionManifest, type ExtensionManifest } from "@openmapx/extension-contracts/extension";
import type { ArtifactMetadata } from "@openmapx/extension-contracts/artifact";
import type { Attribution } from "@openmapx/extension-contracts/attribution";
import { parseContributors } from "@openmapx/extension-contracts/contributors";
import { parseLicensing } from "@openmapx/extension-contracts/licensing";
import { defineWebIntegration, type WebIntegrationModule } from "@openmapx/web-sdk";
const web: WebIntegrationModule = defineWebIntegration({});
void web;
const integration: IntegrationManifest = {id:"demo",domains:["knowledge"]};
const extension: ExtensionManifest = {id:"demo",name:"Demo",version:"0.1.0",platform:"1.0",services:[{repo:"https://github.com/example/demo",service:"demo"}]};
const artifact: ArtifactMetadata = {id:"demo",schemaVersion:1,platformVersion:"1.0",builtAt:"1970-01-01T00:00:00Z"};
const receipts: Attribution[] = parseContributors([]) ?? [];
validateManifest(integration, {firstParty:true}); validateExtensionManifest(extension); parseLicensing(undefined);
const serviceCheck = (service: ServiceManifest) => validateServiceManifest(service, {firstParty:false});
void artifact; void receipts; void serviceCheck;
`,
  );
  for (const compilerOptions of sdkConsumerPrograms["@openmapx/web-sdk"]) {
    writeFileSync(
      join(consumer, "tsconfig.json"),
      JSON.stringify({
        compilerOptions,
        files: ["consumer.ts"],
      }),
    );
    run(process.execPath, [compiler, "-p", join(consumer, "tsconfig.json")], consumer);
  }
  const author = qualifyExternalAuthor({ consumer, tarballs, env });
  if (values["installed-host"]) {
    const vitest = resolve(
      createRequire(import.meta.url).resolve("vitest/package.json"),
      "..",
      "vitest.mjs",
    );
    execFileSync(
      process.execPath,
      [
        vitest,
        "run",
        "--no-cache",
        "--maxWorkers=1",
        "apps/api/src/integration-host.packed.test.ts",
      ],
      {
        cwd: root,
        env: { ...env, OPENMAPX_PACKED_AUTHOR: author },
        stdio: "inherit",
      },
    );
  }
  const cli = join(consumer, "node_modules/@openmapx/extension-cli/dist/cli.js");
  const shapes = join(consumer, "shapes");
  mkdirSync(shapes);
  const examples = ["weather", "geocoding", "knowledge", "engine", "overlay"];
  for (const shape of examples) {
    const provider = shape !== "engine" && shape !== "overlay";
    const id = `packed-${shape}`;
    run(
      process.execPath,
      [
        cli,
        "scaffold",
        provider ? "provider" : shape,
        id,
        ...(provider ? ["--domain", shape] : []),
        "--out",
        shapes,
      ],
      consumer,
    );
    assert(existsSync(join(shapes, id, ".gitignore")), `${shape}: missing .gitignore`);
  }
  const pipelines = await Promise.allSettled(
    examples.map(async (shape) => {
      const directory = join(shapes, `packed-${shape}`);
      for (const script of [
        "lint",
        "check-types",
        "test",
        "build",
        "validate",
        "package",
        "check-install",
      ]) {
        await runAsync("npm", script === "test" ? ["test"] : ["run", script], directory);
      }
      const archive = join(shapes, `packed-${shape}.tar.gz`);
      const members = capture("tar", ["-tzf", archive]).trim().split("\n").sort();
      if (shape === "overlay") {
        const expected = [
          "LICENSE",
          "dist/backend/index.mjs",
          "dist/web/index.mjs",
          "manifest.json",
          "messages/en.json",
          "migrations/0001_init.sql",
          "openmapx-artifact.json",
          "strings/en.json",
        ];
        if (members.includes("dist/licenses.json")) expected.push("dist/licenses.json");
        assert.deepEqual(
          members,
          expected.sort(),
          "Overlay archive members must match the delivery contract",
        );
      }
      const first = createHash("sha256").update(readFileSync(archive)).digest("hex");
      run("npm", ["run", "package"], directory);
      assert.equal(
        createHash("sha256").update(readFileSync(archive)).digest("hex"),
        first,
        `${shape}: non-deterministic archive`,
      );
    }),
  );
  for (const result of pipelines) if (result.status === "rejected") throw result.reason;
  const scaffoldRoot = join(consumer, "scaffolded");
  run(process.execPath, [cli, "--help"], consumer);
  run(
    process.execPath,
    [cli, "scaffold", "integration", "packed-demo", "--domain", "knowledge", "--out", scaffoldRoot],
    consumer,
  );
  const integration = join(scaffoldRoot, "packed-demo");
  const workflow = readFileSync(join(integration, ".github/workflows/validate.yml"), "utf8");
  assert(!workflow.includes("__ID__"), "Generated CI must substitute the integration id");
  assert(workflow.includes("../packed-demo.tar.gz"), "CI must collect the generated artifact");
  const authorReadme = readFileSync(join(integration, "README.md"), "utf8");
  assert(authorReadme.startsWith("# `packed-demo`"), "README must name the generated project");
  assert(authorReadme.includes("npm ci --ignore-scripts"));
  // Exercise the documented pre-publication path with a repo-relative candidate and lockfile.
  mkdirSync(join(integration, "tools"));
  copyFileSync(cliTarball, join(integration, "tools/extension-cli.tgz"));
  run(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--save-dev",
      "./tools/extension-cli.tgz",
    ],
    integration,
  );
  run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], integration);
  run("npm", ["run", "validate"], integration);
  const serviceDir = join(consumer, "service");
  run(
    process.execPath,
    [cli, "scaffold", "service", "packed-service", "--out", serviceDir],
    consumer,
  );
  const servicePath = join(serviceDir, "service.json");
  rejects(
    ["validate", servicePath, "--kind", "service"],
    /must pin its container image by sha256 digest/,
  );
  const service = JSON.parse(readFileSync(servicePath, "utf8"));
  service.container.digest = `sha256:${"0".repeat(64)}`;
  writeFileSync(servicePath, JSON.stringify(service));
  run(process.execPath, [cli, "validate", servicePath, "--kind", "service"], consumer);
  run(
    process.execPath,
    [cli, "package", integration, "--out", join(artifacts, "dry-run.tar.gz"), "--dry-run"],
    consumer,
  );
  const first = join(scaffoldRoot, "packed-demo.tar.gz");
  const second = join(artifacts, "integration-b.tar.gz");
  run("npm", ["run", "package"], integration);
  run(process.execPath, [cli, "package", integration, "--out", second], consumer);
  const hash = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
  assert.equal(hash(first), hash(second), "Integration packaging must be deterministic");
  const members = capture("tar", ["-tzf", first]).trim().split("\n");
  assert(
    !members.some((p) => /(?:^|\/)(?:README\.md|\.github|tools|node_modules)(?:\/|$)/.test(p)),
    "Author instructions, CI and candidate tooling must remain outside the integration artifact",
  );
  // Match the stored member exactly; GNU tar does not normalize a leading "./" here.
  const metadata = JSON.parse(capture("tar", ["-xOf", first, "openmapx-artifact.json"]));
  assert.equal(metadata.id, "packed-demo");
  assert.equal(metadata.schemaVersion, 1);
  const source = join(consumer, "extension-input.json");
  const out = join(consumer, "extension.json");
  writeFileSync(
    source,
    JSON.stringify({
      id: "packed-extension",
      name: "Packed extension",
      version: "0.1.0",
      platform: "1.0",
      services: [
        { repo: "https://github.com/example/service", ref: "v0.1.0", service: "packed-service" },
      ],
      integrations: [
        {
          artifact: "https://example.com/integration.tar.gz",
          sha256: hash(first),
          id: "packed-demo",
        },
      ],
      config: [
        {
          key: "demo",
          default: "fixture",
          targets: [{ component: "service:packed-service", key: "DEMO" }],
        },
      ],
    }),
  );
  run(process.execPath, [cli, "bundle", "--input", source, "--out", out], consumer);
  run(process.execPath, [cli, "validate", out, "--kind", "extension"], consumer);
  function rejects(args, diagnostic) {
    let failure;
    try {
      capture(process.execPath, [cli, ...args], consumer);
    } catch (error) {
      failure = error;
    }
    assert(failure && failure.status !== 0, `CLI unexpectedly accepted: ${args.join(" ")}`);
    assert.match(`${failure.stdout ?? ""}\n${failure.stderr ?? ""}`, diagnostic);
  }
  rejects(["validate", out, "--kind", "unknown"], /Unsupported validation kind/);
  rejects(["check-install", cliTarball], /Archive installation:/);
  const badReceipts = join(consumer, "invalid-contributors.json");
  writeFileSync(badReceipts, JSON.stringify([{ name: "Missing captured provenance" }]));
  rejects(["validate", badReceipts, "--kind", "contributors"], /canonical contributor receipts/);
  const invalid = join(consumer, "invalid-extension.json");
  const untouched = join(consumer, "must-not-exist.json");
  writeFileSync(
    invalid,
    JSON.stringify({ id: "empty", name: "Empty", version: "0.1.0", platform: "1.0" }),
  );
  rejects(["bundle", "--input", invalid, "--out", untouched], /at least one|component/i);
  assert(!existsSync(untouched), "Invalid input must not write output");
  const originalBundle = readFileSync(out, "utf8");
  for (const platform of ["0.9", "1.1", "2.0", ""]) {
    writeFileSync(source, JSON.stringify({ ...JSON.parse(originalBundle), platform }));
    rejects(["bundle", "--input", source, "--out", out], /protocol|major.minor/);
    rejects(
      [
        "bundle",
        "--id",
        "demo",
        "--name",
        "Demo",
        "--version",
        "0.1.0",
        "--platform",
        platform,
        "--service",
        "https://github.com/example/demo,v0.1.0,demo",
        "--out",
        out,
      ],
      /protocol|major.minor/,
    );
    assert.equal(
      readFileSync(out, "utf8"),
      originalBundle,
      "Rejected protocol must preserve the output",
    );
  }
  const manifestPath = join(integration, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, platform: "1.1" }));
  rejects(["validate", integration], /not compatible/);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  // Packaging works on an allowlist: authoring source beside the manifest is
  // left behind, while a declared bundle that was never built is refused.
  writeFileSync(join(integration, "index.js"), "throw new Error('must never run');");
  const withSource = join(artifacts, "with-source.tar.gz");
  run(process.execPath, [cli, "package", integration, "--out", withSource], consumer);
  assert(
    !capture("tar", ["-tzf", withSource]).trim().split("\n").includes("index.js"),
    "Authoring source must remain outside the integration artifact",
  );
  writeFileSync(
    manifestPath,
    JSON.stringify({ ...manifest, backend: { entry: "dist/backend/index.mjs" } }),
  );
  rejects(
    ["package", integration, "--out", join(artifacts, "unbuilt.tar.gz")],
    /dist\/backend\/index\.mjs is missing/,
  );
  assert(
    !existsSync(join(artifacts, "unbuilt.tar.gz")),
    "A rejected package must not create an archive",
  );
  const refused = join(artifacts, "host-import.tar.gz");
  mkdirSync(join(integration, "dist/backend"), { recursive: true });
  writeFileSync(join(integration, "dist/backend/index.mjs"), 'import "@openmapx/core";\n');
  run(process.execPath, [cli, "package", integration, "--out", refused], consumer);
  rejects(["check-install", refused], /Backend bundle imports:.*@openmapx\/core/);
  console.log(
    "All ledger tarballs, SDK entry points, strict consumers, offline author, five scaffold pipelines, deterministic artifacts and rejection paths passed.",
  );
} finally {
  for (const { path, bytes } of sourceManifests) {
    assert(readFileSync(path).equals(bytes), `${path}: packing mutated source manifest`);
    assert(!existsSync(`${path}.prepack`), `${path}: pack backup left behind`);
  }
  for (const [index, path] of supplied.entries())
    assert.equal(
      createHash("sha512").update(readFileSync(path)).digest("hex"),
      candidateHashes[index],
      "Supplied tarball mutated during consumer qualification",
    );
  rmSync(work, { recursive: true, force: true });
}
