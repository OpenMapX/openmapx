import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Command, Option } from "commander";
import packageInfo from "../package.json";
import { runBuild } from "./commands/build.js";
import { type BundleCommandOptions, runBundle } from "./commands/bundle.js";
import { checkInstallArchive } from "./commands/check-install.js";
import { runLint } from "./commands/lint.js";
import { runPackage } from "./commands/package.js";
import {
  type ExtensionShape,
  scaffoldExtension,
  scaffoldIntegration,
  scaffoldService,
} from "./commands/scaffold.js";
import { type AuthoringKind, runValidate } from "./commands/validate.js";

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

const program = new Command();

program
  .name("openmapx-ext")
  .description("OpenMapX extension authoring CLI — scaffold, package, and validate integrations")
  // Keep the global --version before subcommands; bundle owns --version as metadata.
  .enablePositionalOptions()
  .version(packageInfo.version);

const scaffold = program
  .command("scaffold")
  .description("Scaffold a new integration or service from a template");

program
  .command("check-install <archive>")
  .description("Run static host installation checks in a temporary store without executing code")
  .action(async (archive: string) => {
    try {
      const { id } = await checkInstallArchive(archive);
      console.log(`Install check passed: ${id}`);
    } catch (error) {
      console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  });

function printExtensionNextSteps(
  shape: ExtensionShape | "integration",
  id: string,
  destDir: string,
): void {
  console.log(`Scaffolded ${shape} extension "${id}" at ${destDir}`);
  console.log("");
  console.log("Next steps:");
  console.log(`  1. cd ${destDir}`);
  console.log("  2. npm install");
  let step = 3;
  if (shape === "integration") console.log(`  ${step++}. Fill in manifest.json.`);
  const pkg = JSON.parse(readFileSync(join(destDir, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  for (const script of Object.keys(pkg.scripts)) {
    console.log(`  ${step++}. ${script === "test" ? "npm test" : `npm run ${script}`}`);
  }
}

scaffold
  .command("provider <id>")
  .description("Scaffold a provider extension repository (backend bundle)")
  .requiredOption("--domain <domain>", "Provider domain (supported: weather, geocoding, knowledge)")
  .option(
    "--out <dir>",
    "Parent directory; appends the integration id (default: current directory)",
  )
  .addOption(
    new Option("--directory <dir>", "Exact target directory; does not append the id").conflicts(
      "out",
    ),
  )
  .action((id: string, options: { domain: string; out?: string; directory?: string }) => {
    try {
      const destDir = scaffoldExtension({
        shape: "provider",
        id,
        domain: options.domain,
        outDir: options.out,
        directory: options.directory,
      });
      printExtensionNextSteps("provider", id, destDir);
    } catch (err) {
      console.error(`scaffold provider failed: ${(err as Error).message}`);
      process.exit(1);
    }
  });

scaffold
  .command("engine <id>")
  .description("Scaffold an engine adapter extension with a companion service")
  .option(
    "--out <dir>",
    "Parent directory; appends the integration id (default: current directory)",
  )
  .addOption(
    new Option("--directory <dir>", "Exact target directory; does not append the id").conflicts(
      "out",
    ),
  )
  .action((id: string, options: { out?: string; directory?: string }) => {
    try {
      const destDir = scaffoldExtension({
        shape: "engine",
        id,
        outDir: options.out,
        directory: options.directory,
      });
      printExtensionNextSteps("engine", id, destDir);
    } catch (err) {
      console.error(`scaffold engine failed: ${(err as Error).message}`);
      process.exit(1);
    }
  });

scaffold
  .command("overlay <id>")
  .description("Scaffold a map overlay extension (backend, web UI, migrations and messages)")
  .option(
    "--out <dir>",
    "Parent directory; appends the integration id (default: current directory)",
  )
  .addOption(
    new Option("--directory <dir>", "Exact target directory; does not append the id").conflicts(
      "out",
    ),
  )
  .action((id: string, options: { out?: string; directory?: string }) => {
    try {
      const destDir = scaffoldExtension({
        shape: "overlay",
        id,
        outDir: options.out,
        directory: options.directory,
      });
      printExtensionNextSteps("overlay", id, destDir);
    } catch (err) {
      console.error(`scaffold overlay failed: ${(err as Error).message}`);
      process.exit(1);
    }
  });

scaffold
  .command("integration <id>")
  .description("Scaffold a declarative integration directory from the built-in template")
  .option("--domain <domain>", "Primary domain (e.g. knowledge, weather)")
  .option(
    "--out <dir>",
    "Parent directory; appends the integration id (default: current directory)",
  )
  .addOption(
    new Option("--directory <dir>", "Exact target directory; does not append the id").conflicts(
      "out",
    ),
  )
  .action((id: string, options: { domain?: string; out?: string; directory?: string }) => {
    try {
      const destDir = scaffoldIntegration({
        id,
        domain: options.domain,
        outDir: options.out,
        directory: options.directory,
      });
      printExtensionNextSteps("integration", id, destDir);
    } catch (err) {
      console.error(`scaffold integration failed: ${(err as Error).message}`);
      process.exit(1);
    }
  });

scaffold
  .command("service <id>")
  .description("Scaffold a new service.json from the built-in template")
  .option("--out <dir>", "Output directory (defaults to current working directory)", process.cwd())
  .action((id: string, options: { out: string }) => {
    try {
      const destPath = scaffoldService({ id, outDir: options.out });
      console.log(`Scaffolded service "${id}" at ${destPath}`);
      console.log("");
      console.log("Next steps:");
      console.log(
        "  1. Update the image, tag, digest, expose ports, and environment in service.json.",
      );
      console.log("  2. Declare what the service provides in the `provides` array.");
      console.log(
        "  3. If your service owns a Postgres schema, set `ownsSchema` to your schema name.",
      );
    } catch (err) {
      console.error(`scaffold service failed: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program
  .command("package <source>")
  .description("Package an integration into a distributable .tar.gz artifact")
  .requiredOption("--out <file>", "Artifact output path (e.g. my-integration.tar.gz)")
  .option("--dry-run", "List the exact files that would be packaged and their total size")
  .action(async (source: string, options: { out: string; dryRun?: boolean }) => {
    try {
      await runPackage({ source, out: options.out, dryRun: options.dryRun });
    } catch (err) {
      console.error(`package failed: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program
  .command("build [source]")
  .description("Build the backend and web bundles of an integration")
  .option("--backend-entry <file>", "Backend source entry file (default: src/backend/index.ts)")
  .option(
    "--web-entry <file>",
    "Web source entry file (default: src/web/index.tsx or src/web/index.ts)",
  )
  .option("--no-minify", "Disable minification for the web bundle")
  .option("--sourcemap", "Write external source maps beside the bundles")
  .action(
    async (
      source: string | undefined,
      options: {
        backendEntry?: string;
        webEntry?: string;
        minify?: boolean;
        sourcemap?: boolean;
      },
    ) => {
      try {
        await runBuild({
          source: source ?? ".",
          backendEntry: options.backendEntry,
          webEntry: options.webEntry,
          minify: options.minify,
          sourcemap: options.sourcemap,
          onLog: (line) => console.log(line),
        });
      } catch (err) {
        console.error(`build failed: ${(err as Error).message}`);
        process.exit(1);
      }
    },
  );

program
  .command("lint [source]")
  .description("Lint an extension for HTTP, cache-write and deprecated API use")
  .option("--backend-entry <file>", "Backend source entry file")
  .option("--strict", "Treat deprecation warnings as errors")
  .action(
    async (source: string | undefined, options: { backendEntry?: string; strict?: boolean }) => {
      try {
        const result = await runLint({
          source: source ?? ".",
          backendEntry: options.backendEntry,
          strict: options.strict,
        });
        if (!result.backendScanned) {
          console.log("No backend entry. Only SDK deprecation checks apply.");
        }
        for (const finding of result.findings) {
          console.log(`${finding.file}:${finding.line}  ${finding.rule}  ${finding.message}`);
        }
        console.log(`${result.errorCount} errors, ${result.warningCount} warnings`);
        if (result.errorCount > 0) process.exit(1);
      } catch (err) {
        console.error(`lint failed: ${(err as Error).message}`);
        process.exit(1);
      }
    },
  );

program
  .command("validate <source>")
  .description("Validate community integration, service, extension or contributor input")
  .option("--kind <kind>", "integration | service | extension | contributors", "integration")
  .action(async (source: string, options: { kind: AuthoringKind }) => {
    await runValidate(source, options.kind);
  });

program
  .command("bundle")
  .description("Emit an extension.json bundle (N services + N integrations) for the store")
  .option("--id <id>", "Extension id (lowercase, hyphenated)")
  .option("--name <name>", "Display name")
  .option("--version <version>", "Bundle version (SemVer)")
  .option(
    "--input <file>",
    "Complete extension manifest, including config; excludes other input flags",
  )
  .option("--platform <version>", "Minimum extension protocol version")
  .option("--description <text>", "Description")
  .option("--license <spdx>", "SPDX license id")
  .option("--homepage <url>", "Homepage URL")
  .option("--service <repo,ref,serviceId>", "Service component (repeatable)", collect, [])
  .option(
    "--integration <artifactUrl,sha256,id>",
    "Integration component (repeatable)",
    collect,
    [],
  )
  .option("--out <file>", "Output path", "extension.json")
  .action((options: BundleCommandOptions) => {
    try {
      const out = runBundle(options);
      console.log(`Wrote ${out}`);
    } catch (err) {
      console.error(`bundle failed: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program.parse();
