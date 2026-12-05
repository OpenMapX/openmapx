import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { WEB_BUNDLED_DECLARATIONS } from "./bundled-library-policy.mjs";

const sdkRequire = createRequire(
  new URL("../packages/integration-sdk/package.json", import.meta.url),
);
const declarationLibraries = WEB_BUNDLED_DECLARATIONS.map((declaration) => ({
  ...declaration,
  version: JSON.parse(readFileSync(sdkRequire.resolve(`${declaration.name}/package.json`), "utf8"))
    .version,
}));

// The shortest upstream text in these bundles is address-formatter's 1,068
// characters. Allow minor whitespace variation, but never a licence ID alone.
// Review this floor before allowlisting a shorter licence such as ISC or 0BSD.
const MIN_LICENSE_TEXT_LENGTH = 1_000;

export function detectedBundledLibraries({ paths, read }) {
  const libraries = new Map();
  for (const path of paths.filter((path) => /\.(?:[mc]?js|d\.[mc]?ts)$/.test(path))) {
    const source = read(path);
    for (const match of source.matchAll(
      /^\s*\/\/[^\n]*node_modules\/\.pnpm\/((?:@[^/+\s]+\+)?[^/@\s]+)@([^/\s_]+)[^/\s]*\/node_modules\//gm,
    )) {
      const name = match[1].replace("+", "/");
      if (!name.startsWith("@openmapx/"))
        libraries.set(`${name}@${match[2]}`, { name, version: match[2] });
    }
    // Declaration bundling removes module paths; signatures remain independent
    // evidence even when notice generation is disabled.
    if (/\.d\.[mc]?ts$/.test(path)) {
      for (const declaration of declarationLibraries) {
        if (declaration.signature.test(source))
          libraries.set(`${declaration.name}@${declaration.version}`, {
            name: declaration.name,
            version: declaration.version,
          });
      }
    }
  }
  return [...libraries.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
}

export function checkBundledNotices({ paths, read, name, allowlist }) {
  const path = "package/dist/THIRD-PARTY-NOTICES.json";
  const detected = detectedBundledLibraries({ paths, read });
  if (allowlist.size === 0 && !paths.includes(path)) {
    assert(
      detected.length === 0,
      `${name}: unexpected bundled libraries ${detected.map(({ name, version }) => `${name}@${version}`).join(", ")}`,
    );
    return;
  }
  assert(paths.includes(path), `${name}: missing bundled library notices`);
  const report = JSON.parse(read(path));
  assert(
    Array.isArray(report.bundledLibraries) && Array.isArray(report.notices),
    `${name}: invalid bundled library notices`,
  );
  for (const library of detected) {
    assert(
      report.notices.some(
        (notice) => notice.name === library.name && notice.version === library.version,
      ),
      `${name}: missing notice for ${library.name}@${library.version}`,
    );
  }
  for (const library of allowlist.keys()) {
    assert(
      report.notices.some((notice) => notice.name === library),
      `${name}: missing notice for allowlisted ${library}`,
    );
  }
  const seen = new Set();
  for (const notice of report.notices) {
    const key = `${notice.name}@${notice.version}`;
    assert(allowlist.has(notice.name), `${name}: ${notice.name} is not in the bundle allowlist`);
    assert(!seen.has(key), `${name}: duplicate notice for ${key}`);
    seen.add(key);
    assert(
      detected.some(
        (library) => library.name === notice.name && library.version === notice.version,
      ),
      `${name}: ${key} notice has no bundled library evidence`,
    );
    assert(
      typeof notice.license === "string" && notice.license.trim(),
      `${name}: ${key} has no licence identifier`,
    );
    assert.equal(
      notice.license,
      allowlist.get(notice.name),
      `${name}: ${key} licence must be ${allowlist.get(notice.name)}`,
    );
    assert(
      typeof notice.licenseText === "string" &&
        notice.licenseText.trim().length >= MIN_LICENSE_TEXT_LENGTH,
      `${name}: ${key} licence text must contain at least ${MIN_LICENSE_TEXT_LENGTH} characters`,
    );
    if (/\bCC-BY-/.test(notice.license)) {
      for (const field of ["author", "projectUrl", "attribution"]) {
        assert(
          typeof notice[field] === "string"
            ? notice[field].trim()
            : field === "author" &&
                typeof notice.author?.name === "string" &&
                notice.author.name.trim(),
          `${name}: ${key} is missing CC-BY ${field}`,
        );
      }
    }
  }
  assert.deepEqual(
    report.bundledLibraries.map(({ name, version }) => `${name}@${version}`).sort(),
    [...seen].sort(),
    `${name}: bundled library index differs from notices for ${[...allowlist.keys()].join(", ")}`,
  );
}
