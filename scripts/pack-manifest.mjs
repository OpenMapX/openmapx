import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export function transformPackedManifest(manifest, ledgerNames) {
  const packed = { ...manifest };
  for (const field of ["dependencies", "optionalDependencies"]) {
    if (!manifest[field]) continue;
    const dependencies = Object.fromEntries(
      Object.entries(manifest[field]).filter(
        ([name]) => !name.startsWith("@openmapx/") || ledgerNames.has(name),
      ),
    );
    if (Object.keys(dependencies).length) packed[field] = dependencies;
    else delete packed[field];
  }
  return packed;
}

function main(mode) {
  const manifest = resolve("package.json");
  const backup = resolve("package.json.prepack");
  if (mode === "restore") {
    if (existsSync(backup)) renameSync(backup, manifest);
    return;
  }
  if (mode !== "apply") throw new Error("Usage: pack-manifest.mjs <apply|restore>");
  if (existsSync(backup)) {
    throw new Error(
      "A previous pack was interrupted. Run node ../../scripts/pack-manifest.mjs restore first.",
    );
  }
  const ledger = JSON.parse(
    readFileSync(
      process.env.OPENMAPX_PUBLIC_PACKAGES ?? resolve(import.meta.dirname, "public-packages.json"),
      "utf8",
    ),
  );
  const packed = transformPackedManifest(
    JSON.parse(readFileSync(manifest, "utf8")),
    new Set(ledger.packages.map((entry) => entry.name)),
  );
  copyFileSync(manifest, backup);
  writeFileSync(manifest, `${JSON.stringify(packed, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try {
    main(process.argv[2]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
