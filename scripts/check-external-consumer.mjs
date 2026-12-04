// Run against the exact SDK installed by the packed-package qualification. No
// workspace links, repaired manifests or additional installs enter this check.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { sdkConsumerPrograms } from "./sdk-consumer-programs.mjs";

const reviewedTypes = JSON.parse(
  readFileSync(
    new URL("../packages/integration-sdk/scripts/surface-types.json", import.meta.url),
    "utf8",
  ),
);

export function checkExternalConsumer({
  consumer,
  compiler = createRequire(import.meta.url).resolve("typescript/bin/tsc"),
  surfaceTypes = reviewedTypes,
  types = ["node"],
}) {
  const manifest = JSON.parse(
    readFileSync(join(consumer, "node_modules/@openmapx/integration-sdk/package.json"), "utf8"),
  );
  const entryPoints = Object.keys(manifest.exports).filter((entry) => !entry.endsWith(".json"));
  const imports = Object.entries(surfaceTypes).map(([entry, names], index) => {
    if (!entryPoints.includes(entry)) throw new Error(`Unknown SDK type entry: ${entry}`);
    const bindings = names.map((name) => `${name} as T${index}_${name}`).join(", ");
    return `import type { ${bindings} } from "@openmapx/integration-sdk${entry.slice(1)}";`;
  });
  for (const [index, entry] of entryPoints.entries()) {
    imports.push(
      `import * as E${index} from "@openmapx/integration-sdk${entry.slice(1)}"; void E${index};`,
    );
  }
  writeFileSync(join(consumer, "sdk-consumer.ts"), `${imports.join("\n")}\n`);
  for (const compilerOptions of sdkConsumerPrograms["@openmapx/integration-sdk"]) {
    const config = join(consumer, "tsconfig.sdk.json");
    writeFileSync(
      config,
      JSON.stringify({
        compilerOptions: {
          ...compilerOptions,
          types,
        },
        files: ["sdk-consumer.ts"],
      }),
    );
    try {
      execFileSync(process.execPath, [compiler, "-p", config], { cwd: consumer, stdio: "pipe" });
    } catch (error) {
      throw new Error(`External SDK consumer failed:\n${error.stdout ?? ""}${error.stderr ?? ""}`, {
        cause: error,
      });
    }
  }
  console.log(
    "external consumer: every backend SDK type and entry point passed without DOM globals",
  );
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (!process.argv[2])
    throw new Error("Usage: check-external-consumer.mjs <installed-consumer-directory>");
  checkExternalConsumer({ consumer: resolve(process.argv[2]) });
}
