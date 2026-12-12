import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";

const { packages } = JSON.parse(
  readFileSync(new URL("./public-packages.json", import.meta.url), "utf8"),
);

function internal(file) {
  const path = file.split(sep).join("/");
  if (!/^(apps|packages|integrations|services)\//.test(path)) return false;
  // Mobile prebuild and release tooling, QA reports and the brands build script run outside the application.
  if (
    /^apps\/mobile\/(?:compliance|config|plugins|qa|release)\//.test(path) ||
    path === "packages/brands/src/generate.ts"
  )
    return false;
  if (packages.some(({ directory }) => path.startsWith(`${directory}/`))) return false;
  if (
    /\/(?:test|__tests__|__fixtures__|fixtures|testing|generated|_template|templates|scripts|e2e|migrations)\//.test(
      path,
    )
  )
    return false;
  if (/\.(?:test|spec|generated|d)\.[jt]sx?$/.test(path)) return false;
  if (
    /^integrations\/[^/]+\/(?:index|map-layer|legend|panel|map-control|validate-config)\.tsx?$/.test(
      path,
    )
  )
    return false;
  return !/^apps\/web\/src\/app\/.*\b(?:page|layout|route|default|template|loading|error|not-found|global-error)\.tsx?$/.test(
    path,
  );
}

// Production-mode Knip establishes the reachability gap. Matching filenames
// are a triage hint, not proof either of a test import or of safe removal.
function hasMatchingTest(file, exists) {
  const stem = basename(file).replace(/\.[jt]sx?$/, "");
  return [dirname(file), join(dirname(file), "__tests__")].some((dir) =>
    [".test.ts", ".test.tsx", ".spec.ts", ".spec.tsx"].some((suffix) =>
      exists(join(dir, stem + suffix)),
    ),
  );
}

export default function advisory(data, exists = (file) => existsSync(join(data.cwd, file))) {
  for (const type of ["files", "exports", "types"]) {
    const entries = Object.entries(data.issues[type]).filter(
      ([file]) => internal(file) && (type !== "files" || hasMatchingTest(file, exists)),
    );
    data.issues[type] = Object.fromEntries(entries);
    data.counters[type] = entries.reduce(
      (sum, [, symbols]) => sum + Object.keys(symbols).length,
      0,
    );
  }
  return data;
}
