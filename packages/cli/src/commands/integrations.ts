import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { COMPONENT_ID_MAX_LENGTH, isComponentId } from "@openmapx/core/component-id";
import {
  listIntegrations as coreListIntegrations,
  type IntegrationSummary,
  installIntegration,
  packageIntegration,
  removeIntegration,
  validateIntegrationDirectory,
} from "@openmapx/integration-framework/installer";
import { type Command, Option } from "commander";
import kleur from "kleur";
import {
  agentContainerRunning,
  INTEGRATION_COMMAND_EXIT,
  IntegrationInspectionRefused,
  installThroughAgentContainer,
  installThroughLocalAgent,
  removeThroughAgentContainer,
  removeThroughLocalAgent,
  runsInAgent,
} from "../lib/agent-integrations";
import { log, table } from "../lib/output";
import { repoPaths, resolveInvocationPath } from "../lib/paths";
import { sha256File } from "../lib/sha256-file";

export function listIntegrations(opts: { rootDir?: string; includeBuiltIn?: boolean } = {}) {
  const paths = repoPaths(opts.rootDir);
  return coreListIntegrations({ rootDir: paths.root, includeBuiltIn: opts.includeBuiltIn });
}

// Re-export from core so test files (and any other in-monorepo caller) can
// pull the same symbol from a single module path.
export { installIntegration, removeIntegration };
export const validateIntegration = validateIntegrationDirectory;

export function formatIntegrationsTable(rows: IntegrationSummary[]): string {
  if (rows.length === 0) return "(no community integrations installed)";
  return table(
    [
      { key: "id", header: "ID" },
      { key: "version", header: "Version" },
      { key: "quality", header: "Quality" },
      { key: "name", header: "Name" },
    ],
    rows.map((r) => ({
      id: r.id,
      version: r.version,
      quality: r.quality,
      name: r.name,
    })),
  );
}

const VALID_ID = /^[a-z][a-z0-9-]*$/;
const TEMPLATE_DIR = "_template";

export interface ScaffoldOptions {
  id: string;
  domain?: string;
  integrationsDir: string;
}

export function scaffoldIntegration({ id, domain, integrationsDir }: ScaffoldOptions): string {
  if (!VALID_ID.test(id) || !isComponentId(id)) {
    throw new Error(
      `Invalid integration id "${id}". Must start with a lowercase letter, contain only lowercase letters, digits, and single hyphens between them, and be at most ${COMPONENT_ID_MAX_LENGTH} characters.`,
    );
  }

  const destDir = join(integrationsDir, id);
  if (existsSync(destDir)) {
    throw new Error(
      `Integration "${id}" already exists at ${destDir}. Choose a different id or remove the existing directory.`,
    );
  }

  const templateDir = join(integrationsDir, TEMPLATE_DIR);
  if (!existsSync(templateDir)) {
    throw new Error(
      `Template directory not found at ${templateDir}. Make sure the repo is complete.`,
    );
  }

  const domainToken = domain ?? "__DOMAIN__";

  mkdirSync(destDir, { recursive: true });
  cpSync(templateDir, destDir, { recursive: true });

  substituteTokensInDir(destDir, id, domainToken);

  const pkgTemplate = join(destDir, "package.json.template");
  if (existsSync(pkgTemplate)) {
    renameSync(pkgTemplate, join(destDir, "package.json"));
  }

  return destDir;
}

function substituteTokensInDir(dir: string, id: string, domain: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      substituteTokensInDir(fullPath, id, domain);
    } else if (entry.isFile()) {
      const content = readFileSync(fullPath, "utf-8");
      const replaced = content.replaceAll("__ID__", id).replaceAll("__DOMAIN__", domain);
      if (replaced !== content) {
        writeFileSync(fullPath, replaced, "utf-8");
      }
    }
  }
}

function streamLog(line: string, stream: "stdout" | "stderr"): void {
  if (stream === "stderr") log.warn(line);
  else log.dim(line);
}

/** The only source the agent's fixed CLI fetches itself: an https artifact pinned by SHA-256. */
function agentArtifactSource(source: string | undefined, sha256: string | undefined) {
  if (!source || !/^https:\/\//.test(source) || !sha256 || !/^[a-fA-F0-9]{64}$/.test(sha256)) {
    throw new Error(
      "Inside the operations agent, install an https artifact with --sha256, or run `openmapx integrations install` on the host",
    );
  }
  return { kind: "artifact" as const, url: source, sha256: sha256.toLowerCase() };
}

/** Only a development checkout can load a direct installation. */
function requireCheckout(): void {
  if (process.env.OPENMAPX_LAUNCHER_VERSION !== undefined || process.env.OPS_AGENT_URL?.trim())
    throw new Error(
      "The operations agent must be running to change installed integrations. No checkout files were changed.",
    );
}

export function registerIntegrationsCommands(program: Command): void {
  const integrations = program
    .command("integrations")
    .description("Manage community integrations in the operations agent's integration store");

  integrations
    .command("scaffold <id>")
    .description(
      "Scaffold a new built-in integration under integrations/<id>/ from the _template directory",
    )
    .option("--domain <domain>", "Primary domain for the integration (e.g. knowledge, weather)")
    .action((id: string, options: { domain?: string }) => {
      const paths = repoPaths();
      try {
        const destDir = scaffoldIntegration({
          id,
          domain: options.domain,
          integrationsDir: paths.integrationsDir,
        });
        log.ok(`Scaffolded integration ${kleur.bold(id)} at ${destDir}`);
        log.info("");
        log.info("Next steps:");
        log.dim(
          `  1. Fill in manifest.json — add dataSources[], update healthCheck.url, set author.`,
        );
        log.dim(`  2. Implement setup(ctx) in index.ts.`);
        log.dim(`  3. Run pnpm install to pick up the new workspace package.`);
        log.dim(`  4. Start the API (pnpm dev) — the host loads it automatically.`);
        log.dim(`  5. Read the full walkthrough: docs/docs/developer/writing-an-integration.md`);
      } catch (err) {
        log.err(`scaffold failed: ${(err as Error).message}`);
        process.exit(1);
      }
    });

  integrations
    .command("list")
    .description("List community integrations in a development checkout")
    .option("--include-built-in", "Also list built-in integrations under integrations/")
    .action((options: { includeBuiltIn?: boolean }) => {
      const rows = listIntegrations({ includeBuiltIn: options.includeBuiltIn });
      console.log(formatIntegrationsTable(rows));
    });

  integrations
    .command("install [source]")
    .description("Install a community integration from source or a .tar.gz artifact")
    .option("--ref <ref>", "Branch or tag to clone (Git sources only)")
    .option("--artifact", "Treat source as a prebuilt OpenMapX integration artifact")
    .option("--sha256 <hash>", "Expected sha256 for an artifact install")
    .addOption(
      new Option(
        "--upload <sha256>",
        "Install an archive staged for the operations agent",
      ).hideHelp(),
    )
    .action(
      async (
        source: string | undefined,
        options: {
          ref?: string;
          artifact?: boolean;
          sha256?: string;
          upload?: string;
        },
      ) => {
        const paths = repoPaths();
        try {
          if (runsInAgent()) {
            // The operations agent's fixed CLI: the agent installs and records it.
            const id = await installThroughLocalAgent(
              options.upload
                ? { kind: "upload", sha256: options.upload.toLowerCase() }
                : agentArtifactSource(source, options.sha256),
            );
            log.ok(`Installed integration ${kleur.bold(id)} through the operations agent`);
            return;
          }
          if (!source) throw new Error("A source is required");
          if (await agentContainerRunning()) {
            await installThroughAgentContainer({ source, ...options });
            log.dim("Restart the API so the integration host picks up the new manifest:");
            log.dim("  openmapx services restart api");
            return;
          }
          requireCheckout();
          // A local artifact or directory is a path the operator typed; Git sources and URLs pass unchanged.
          const remote =
            /^([a-z][a-z0-9+.-]*:\/\/|git@)/i.test(source) ||
            (!options.artifact && source.startsWith("github:"));
          const result = await installIntegration({
            rootDir: paths.root,
            source: remote ? source : resolveInvocationPath(source),
            sourceKind: options.artifact ? "artifact" : "source",
            ref: options.ref,
            artifactSha256: options.sha256,
            onLog: streamLog,
          });
          log.ok(
            `${result.replaced ? "Replaced" : "Installed"} integration ${kleur.bold(result.id)}`,
          );
          log.dim(result.directory);
          log.warn(
            "The operations agent is not running, so this was installed directly. The agent loads only integrations it installed: run this command again once the stack is up.",
          );
        } catch (err) {
          log.err(`install failed: ${(err as Error).message}`);
          process.exit(
            err instanceof IntegrationInspectionRefused
              ? INTEGRATION_COMMAND_EXIT.inspectionRefused
              : 1,
          );
        }
      },
    );

  integrations
    .command("remove <id>")
    .description("Remove a community integration")
    .action(async (id: string) => {
      const paths = repoPaths();
      try {
        if (runsInAgent()) {
          const removed = await removeThroughLocalAgent(id);
          if (!removed) {
            process.exitCode = INTEGRATION_COMMAND_EXIT.alreadyAbsent;
            return;
          }
          log.ok(`Removed ${kleur.bold(id)}`);
          return;
        }
        if (await agentContainerRunning()) {
          await removeThroughAgentContainer(id);
          log.dim("(restart the api service to deactivate)");
          return;
        }
        requireCheckout();
        const result = removeIntegration({ rootDir: paths.root, id });
        log.ok(`Removed ${kleur.bold(id)}`);
        log.dim(result.directory);
        log.dim("(restart the api service to deactivate)");
      } catch (err) {
        log.err((err as Error).message);
        process.exit(1);
      }
    });

  integrations
    .command("validate [id]")
    .description("Validate one or all community integration manifests in a development checkout")
    .action((id: string | undefined) => {
      const paths = repoPaths();
      const targets: string[] = [];
      if (id) {
        targets.push(join(paths.customIntegrationsDir, id));
      } else if (existsSync(paths.customIntegrationsDir)) {
        for (const entry of readdirSync(paths.customIntegrationsDir, { withFileTypes: true })) {
          if (entry.isDirectory()) targets.push(join(paths.customIntegrationsDir, entry.name));
        }
      }

      if (targets.length === 0) {
        log.info("(no community integrations to validate)");
        return;
      }

      let allOk = true;
      for (const dir of targets) {
        const result = validateIntegrationDirectory(dir);
        if (result.valid) {
          log.ok(`${result.id}: manifest valid`);
        } else {
          allOk = false;
          log.err(`${result.id}: invalid`);
          for (const e of result.errors) log.dim(`    - ${e}`);
        }
      }
      if (!allOk) process.exit(1);
    });

  integrations
    .command("package <source>")
    .description("Create a .tar.gz artifact for review and installation on the host")
    .requiredOption("--out <file>", "Artifact output path")
    .action(async (source: string, options: { out: string }) => {
      const paths = repoPaths();
      try {
        const result = await packageIntegration({
          rootDir: paths.root,
          source: resolveInvocationPath(source),
          outFile: resolveInvocationPath(options.out),
          onLog: streamLog,
        });
        log.ok(`Packaged integration ${kleur.bold(result.id)}`);
        log.dim(result.artifactPath);
        log.info(`SHA-256 ${await sha256File(result.artifactPath)}`);
      } catch (err) {
        log.err(`package failed: ${(err as Error).message}`);
        process.exit(1);
      }
    });
}
