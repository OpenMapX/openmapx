import assert from "node:assert/strict";
import { isBuiltin } from "node:module";
import { resolve } from "node:path";
import { moduleReferences } from "./check-declared-imports.mjs";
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

export function checkPackedPackage({ paths, read, name, ledgerNames, apiReport }) {
  assert(paths.includes("package/README.md"), `${name}: missing consumer README`);
  assert(paths.includes("package/LICENSE"), `${name}: missing licence`);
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
            ...(name === "@openmapx/integration-sdk"
              ? ["package/dist/THIRD-PARTY-NOTICES.json"]
              : []),
          ].includes(path) ||
          (/^package\/dist\/(?:[^/]+\/)*[^/]+\.(?:js|mjs|d\.ts)$/.test(path) &&
            !/\.(?:test|spec)\./.test(path)),
      ),
      `${name}: source/build metadata/private files leaked`,
    );
    assert(
      paths.includes("package/api-report.json") && read("package/api-report.json") === apiReport,
      `${name}: API report differs from committed report`,
    );
    if (name === "@openmapx/integration-sdk") {
      const path = "package/dist/THIRD-PARTY-NOTICES.json";
      assert(paths.includes(path), `${name}: missing bundled library notices`);
      const report = JSON.parse(read(path));
      assert(
        Array.isArray(report.bundledLibraries) && Array.isArray(report.notices),
        `${name}: invalid bundled library notices`,
      );
      for (const library of report.bundledLibraries) {
        const notice = report.notices.find(
          (notice) => notice.name === library.name && notice.version === library.version,
        );
        assert(notice, `${name}: missing notice for ${library.name}@${library.version}`);
        assert(
          typeof notice.licenseText === "string" && notice.licenseText.trim(),
          `${name}: ${library.name} has no licence text`,
        );
      }
    }
  }
  const manifest = JSON.parse(read("package/package.json"));
  assert.equal(manifest.name, name, "Packed package identity mismatch");
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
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
  for (const path of paths.filter((path) => /\.(?:js|mjs|d\.ts)$/.test(path))) {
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
