import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";

export function transformPackedManifest(manifest, ledgerNames) {
  const packed = { ...manifest };
  for (const field of ["dependencies", "optionalDependencies", "devDependencies"]) {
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
  if (!["apply", "stage"].includes(mode))
    throw new Error("Usage: pack-manifest.mjs <apply|restore|stage>");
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
  if (mode === "stage") {
    const directory = resolve(".publish");
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory);
    for (const file of new Set([...(packed.files ?? []), "README.md"])) {
      cpSync(resolve(file), resolve(directory, file), { recursive: true });
    }
    const { directory: _directory, ...publishConfig } = packed.publishConfig ?? {};
    const { scripts: _scripts, ...staged } = packed;
    writeFileSync(
      resolve(directory, "package.json"),
      `${JSON.stringify({ ...staged, publishConfig }, null, 2)}\n`,
    );
    return;
  }
  copyFileSync(manifest, `${backup}.tmp`);
  renameSync(`${backup}.tmp`, backup);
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
