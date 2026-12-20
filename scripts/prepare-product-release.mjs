import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseReleaseNoteFragment } from "./check-release-information.mjs";
import {
  assert,
  productVersionPattern,
  readProductReleaseConfig,
} from "./product-release-config.mjs";
import { recordReleasedMigrations } from "./released-migrations.mjs";
export function prepareReleaseRecord(root, version, fragments = []) {
  assert(productVersionPattern.test(version), "Use an unprefixed alpha/beta/rc version");
  try {
    execFileSync("git", ["rev-parse", "--verify", `refs/tags/v${version}`], {
      cwd: root,
      stdio: "ignore",
    });
    throw new Error("Version tag already exists; choose a new version");
  } catch (error) {
    if (error.status === undefined) throw error;
  }
  const remote = execFileSync(
    "git",
    ["ls-remote", "--tags", "origin", `refs/tags/v${version}`, `refs/tags/v${version}^{}`],
    { cwd: root, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  assert(remote.trim() === "", "Version already exists on origin; choose a new version");
  const path = resolve(root, "scripts/product-release.json");
  const current = readProductReleaseConfig(readFileSync(path, "utf8"));
  const parsed = fragments.map((fragment) => {
    assert(
      /^release-notes\/[a-z0-9][a-z0-9-]*\.md$/.test(fragment) &&
        fragment !== "release-notes/README.md",
      "Choose explicit release-note fragments",
    );
    const { impacts, body } = parseReleaseNoteFragment(
      readFileSync(resolve(root, fragment), "utf8"),
      fragment,
    );
    return { impacts, body: body.trim() };
  });
  const impacts =
    version === current.version && parsed.length === 0
      ? current.impacts
      : [...new Set(parsed.flatMap((entry) => entry.impacts))].sort();
  const entries = parsed.map((entry) => entry.body);
  const next = { ...current, version, notesPath: `docs/docs/releases/${version}.md`, impacts };
  const notesPath = resolve(root, next.notesPath);
  mkdirSync(dirname(notesPath), { recursive: true });
  try {
    writeFileSync(
      notesPath,
      `---\ntitle: ${version} preparation\n---\n\nIntended prerelease; not published.\n\n## Changes and operator actions\n\n${entries.join("\n\n") || "Curate the changes and required operator actions before selecting a candidate."}\n\n## Compatibility and limitations\n\nExperimental linux/amd64 images; extension protocol 1.0. Package and mobile versions are independent.\n\n## Installation, upgrade and recovery\n\nRehearse the declared upgrade origins with the exact candidate. Image rollback does not undo database migrations. Record real checks and recovery limits before publication.\n`,
      { flag: "wx" },
    );
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    assert(
      entries.length === 0 && version === current.version,
      "Notes already exist; edit the page and its version, notesPath and impacts in scripts/product-release.json deliberately",
    );
  }
  // The release ships every committed API migration; from now on the drift
  // gate keeps them unchanged and later migrations newer than them.
  recordReleasedMigrations(root);
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [flag, version, ...fragments] = process.argv.slice(2);
  assert(
    flag === "--version",
    "Usage: node scripts/prepare-product-release.mjs --version 2027.1.0-beta.2 [release-notes/fragment.md ...]",
  );
  prepareReleaseRecord(process.cwd(), version, fragments);
}
