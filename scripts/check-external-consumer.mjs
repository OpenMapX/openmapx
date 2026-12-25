// Qualify the exact installed tarball against the committed public surface.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { sdkConsumerPrograms } from "./sdk-consumer-programs.mjs";

export function checkExternalConsumer({
  consumer,
  compiler = createRequire(import.meta.url).resolve("typescript/bin/tsc6"),
  packageName = "@openmapx/integration-sdk",
  report = JSON.parse(
    readFileSync(
      new URL(`../packages/${packageName.split("/")[1]}/api-report.json`, import.meta.url),
      "utf8",
    ),
  ),
  types,
}) {
  const imports = [];
  const runtime = [];
  for (const [index, [entry, exports]] of Object.entries(report.entries).entries()) {
    const specifier = `${packageName}${entry.slice(1)}`;
    const values = [];
    const typeNames = [];
    for (const [name, details] of Object.entries(exports)) {
      const binding = `${name} as E${index}_${name}`;
      if (["interface", "type"].includes(details.kind)) typeNames.push(binding);
      else values.push(binding);
    }
    if (typeNames.length)
      imports.push(`import type { ${typeNames.join(", ")} } from ${JSON.stringify(specifier)};`);
    if (values.length) {
      const statement = `import { ${values.join(", ")} } from ${JSON.stringify(specifier)};`;
      imports.push(statement);
      runtime.push(statement);
    }
    // Even an entry containing only types must resolve from the installed package.
    runtime.push(`await import(${JSON.stringify(specifier)});`);
  }
  runtime.push(
    `await import(${JSON.stringify(`${packageName}/api-report.json`)}, { with: { type: "json" } });`,
  );
  writeFileSync(join(consumer, "sdk-consumer.ts"), `${imports.join("\n")}\n`);
  writeFileSync(join(consumer, "sdk-consumer.mjs"), `${runtime.join("\n")}\n`);
  for (const compilerOptions of sdkConsumerPrograms[packageName]) {
    const config = join(consumer, "tsconfig.sdk.json");
    writeFileSync(
      config,
      JSON.stringify({
        compilerOptions: { ...compilerOptions, ...(types ? { types } : {}) },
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
  try {
    execFileSync(process.execPath, [join(consumer, "sdk-consumer.mjs")], {
      cwd: consumer,
      stdio: "pipe",
    });
  } catch (error) {
    throw new Error(`External SDK runtime failed:\n${error.stdout ?? ""}${error.stderr ?? ""}`, {
      cause: error,
    });
  }
  console.log(`external consumer: every recorded type, value and subpath of ${packageName} passed`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (!process.argv[2])
    throw new Error("Usage: check-external-consumer.mjs <installed-consumer-directory>");
  checkExternalConsumer({ consumer: resolve(process.argv[2]) });
}
