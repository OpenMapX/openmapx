import assert from "node:assert/strict";
import { isBuiltin } from "node:module";
import { resolve } from "node:path";
import { PACKAGE_BUNDLED_LIBRARIES } from "./bundled-library-policy.mjs";
import { moduleReferences } from "./check-declared-imports.mjs";
import { checkBundledNotices } from "./packed-library-notices.mjs";
import { isPrivatePackagePath } from "./packed-package-paths.mjs";

export function suppliedTarballs(values, ledgerNames) {
  const paths = new Map();
  for (const value of values) {
    const split = value.indexOf("=");
    const name = value.slice(0, split);
    assert(split > 0 && ledgerNames.has(name), `Unknown candidate package: ${name}`);
    assert(!paths.has(name), `Duplicate candidate package: ${name}`);
    assert(value.slice(split + 1), `Missing candidate path: ${name}`);
    paths.set(name, resolve(value.slice(split + 1)));
  }
  assert(paths.size === 0 || paths.size === ledgerNames.size, "Supply all ledger packages or none");
  return paths;
}

export function checkPackedPackage({
  paths,
  read: readFile,
  name,
  ledgerNames,
  apiReport,
  expectedVersion = "",
  bundledAllowlist = PACKAGE_BUNDLED_LIBRARIES[name],
}) {
  const contents = new Map();
  const read = (path) => {
    if (!contents.has(path)) contents.set(path, readFile(path));
    return contents.get(path);
  };
  assert(bundledAllowlist, `${name}: missing bundled-library policy`);
  assert(paths.includes("package/README.md"), `${name}: missing consumer README`);
  assert(paths.includes("package/LICENSE"), `${name}: missing licence`);
  assert(!paths.some((path) => path.endsWith(".map")), `${name}: private source map leaked`);
  assert(!paths.some(isPrivatePackagePath), `${name}: source/private files leaked`);
  const sdk = ["@openmapx/integration-sdk", "@openmapx/web-sdk"].includes(name);
  if (sdk) {
    assert(
      paths.every(
        (path) =>
          [
            "package/LICENSE",
            "package/README.md",
            "package/package.json",
            "package/api-report.json",
            "package/dist/THIRD-PARTY-NOTICES.json",
          ].includes(path) ||
          (/^package\/dist\/(?:[^/]+\/)*[^/]+\.(?:[mc]?js|d\.[mc]?ts)$/.test(path) &&
            !/\.(?:test|spec)\./.test(path)),
      ),
      `${name}: source/build metadata/private files leaked`,
    );
    assert(
      paths.includes("package/api-report.json") && read("package/api-report.json") === apiReport,
      `${name}: API report differs from committed report`,
    );
  }
  checkBundledNotices({ paths, read, name, allowlist: bundledAllowlist });
  const manifest = JSON.parse(read("package/package.json"));
  assert.equal(manifest.name, name, "Packed package identity mismatch");
  if (expectedVersion)
    assert.equal(manifest.version, expectedVersion, `${name}: packed version mismatch`);
  const fields = ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"];
  for (const field of fields) {
    for (const [dependency, version] of Object.entries(manifest[field] ?? {})) {
      assert(
        !String(version).startsWith("workspace:"),
        `${name}: unresolved workspace dependency ${dependency}`,
      );
      if (dependency.startsWith("@openmapx/")) {
        assert(ledgerNames.has(dependency), `${name}: private dependency ${dependency}`);
        assert(
          /^(?:\^|~)?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(String(version)),
          `${name}: dependency needs a plain semver range: ${dependency}`,
        );
      }
      if (sdk && field === "dependencies")
        assert(
          ledgerNames.has(dependency) || dependency === "zod",
          `${name}: unexpected SDK dependency ${dependency}`,
        );
    }
  }
  function targets(value) {
    return typeof value === "string" ? [value] : Object.values(value ?? {}).flatMap(targets);
  }
  for (const path of targets(manifest.exports)) {
    assert(
      /^\.\/(dist|schemas)\//.test(path) || ["./api-report.json", "./package.json"].includes(path),
      `${name}: source export ${path}`,
    );
    assert(paths.includes(`package/${path.slice(2)}`), `${name}: missing export ${path}`);
  }
  const declared = new Set([
    name,
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ]);
  for (const path of paths.filter((path) => /\.(?:[mc]?js|d\.[mc]?ts)$/.test(path))) {
    for (const { specifier } of moduleReferences(path, read(path))) {
      const packageName = specifier?.startsWith("@")
        ? specifier.split("/").slice(0, 2).join("/")
        : specifier?.split("/")[0];
      assert(
        specifier &&
          (specifier.startsWith("./") ||
            specifier.startsWith("../") ||
            isBuiltin(specifier) ||
            declared.has(packageName)),
        `${name}: undeclared import ${specifier} in ${path}`,
      );
    }
  }
}
