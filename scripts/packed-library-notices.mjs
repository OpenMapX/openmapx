import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const sdkRequire = createRequire(
  new URL("../packages/integration-sdk/package.json", import.meta.url),
);
const geojsonVersion = JSON.parse(
  readFileSync(sdkRequire.resolve("@types/geojson/package.json"), "utf8"),
).version;

// The shortest upstream text in these bundles is address-formatter's 1,068
// characters. Allow minor whitespace variation, but never a licence ID alone.
const MIN_LICENSE_TEXT_LENGTH = 1_000;

export function detectedBundledLibraries({ paths, read }) {
  const libraries = new Map();
  for (const path of paths.filter((path) => /\.(?:m?js|d\.ts)$/.test(path))) {
    const source = read(path);
    for (const match of source.matchAll(
      /^\s*\/\/[^\n]*node_modules\/\.pnpm\/((?:@[^/+\s]+\+)?[^/@\s]+)@([^/\s_]+)[^/\s]*\/node_modules\//gm,
    )) {
      const name = match[1].replace("+", "/");
      if (!name.startsWith("@openmapx/"))
        libraries.set(`${name}@${match[2]}`, { name, version: match[2] });
    }
    // Rollup's declaration bundler removes module paths. Recognize the actual
    // GeoJSON declarations too, so disabling notice generation cannot hide them.
    if (
      path.endsWith(".d.ts") &&
      /\b(?:type GeoJsonTypes\s*=|interface GeoJsonObject\b)/.test(source)
    ) {
      libraries.set(`@types/geojson@${geojsonVersion}`, {
        name: "@types/geojson",
        version: geojsonVersion,
      });
    }
  }
  return [...libraries.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
}

export function checkBundledNotices({ paths, read, name, allowlist }) {
  const path = "package/dist/THIRD-PARTY-NOTICES.json";
  assert(paths.includes(path), `${name}: missing bundled library notices`);
  const report = JSON.parse(read(path));
  assert(
    Array.isArray(report.bundledLibraries) && Array.isArray(report.notices),
    `${name}: invalid bundled library notices`,
  );
  const detected = detectedBundledLibraries({ paths, read });
  for (const library of detected) {
    assert(
      report.notices.some(
        (notice) => notice.name === library.name && notice.version === library.version,
      ),
      `${name}: missing notice for ${library.name}@${library.version}`,
    );
  }
  for (const library of allowlist) {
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
    `${name}: bundled library index differs from notices for ${[...allowlist].join(", ")}`,
  );
}
