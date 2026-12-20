import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  describeThrown,
  type IntegrationContext,
  type IntegrationLoadError,
  type LoadedIntegration,
  type Logger,
} from "@openmapx/integration-framework";
import { integrationBackendBundlePath } from "@openmapx/integration-framework/installer";
import type { FastifyInstance } from "fastify";
import { applyExtensionMigrations, schemaAheadAttentionKey } from "./extension-migrations";
import { assertBundleImports } from "./integration-bundle-imports";
import { type IntegrationCodeCache, prepareIntegrationCodeCache } from "./integration-code-cache";
import { readIntegrationFile } from "./integration-files";
import {
  getIntegrationScope,
  type IntegrationSetupContext,
  revokeIntegrationScope,
  runShutdownHandlers,
} from "./integration-host-context";
import { manifestDeclaresSecretFields } from "./integration-host-discovery";
import { publicIntegrationContext } from "./integration-public-context";
import {
  type IntegrationScope,
  PROCESS_SHUTDOWN_BUDGET_MS,
  runInIntegrationScope,
  SETUP_DEADLINE_MS,
  SETUP_WARNING_MS,
} from "./integration-scope";
import { runPendingErasures, syncSubjectHandlerTable } from "./privacy/extension-subject-data";
import { processLogger } from "./process-logger";
import { markIntegrationLoaded, markIntegrationLoading } from "./safe-mode";
import { raiseAttention, resolveAttention } from "./services/attention";

type SetupFunction = (ctx: IntegrationContext) => void | Promise<void>;

type ConfigValidator = (
  changes: Record<string, unknown>,
  config: Record<string, unknown>,
) => unknown;

function resolveBuiltInBackendEntryPoint(directory: string): string | null {
  const bundled = integrationBackendBundlePath(directory);
  if (existsSync(bundled)) return bundled;
  const modulePath = join(directory, "index.ts");
  const jsModulePath = join(directory, "index.js");
  if (existsSync(modulePath)) return modulePath;
  return existsSync(jsModulePath) ? jsModulePath : null;
}

/** The only backend entry an installed integration can declare. */
const INSTALLED_BACKEND_ENTRY = "dist/backend/index.mjs";

let codeCache: IntegrationCodeCache | null = null;

export function resetIntegrationCodeCache(): void {
  codeCache = null;
}

/**
 * Prepared on first use after each boot rather than at boot, so a host
 * without installed backend code never touches the cache directory.
 */
function integrationCodeCache(): IntegrationCodeCache {
  codeCache ??= prepareIntegrationCodeCache();
  return codeCache;
}

/**
 * The `file:` URL of an installed integration's verified backend bundle in the
 * code cache, or null when its manifest declares no backend entry. Only bytes
 * the operations agent recorded are read, and the URL is keyed by their
 * SHA-256, so unchanged bytes reuse the module Node already holds and new
 * bytes get a fresh one.
 */
async function installedBackendImportSpecifier(
  integration: LoadedIntegration,
): Promise<string | null> {
  if (integration.manifest.backend?.entry !== INSTALLED_BACKEND_ENTRY) return null;
  const bytes = readIntegrationFile(integration.directory, INSTALLED_BACKEND_ENTRY);
  if (!bytes) throw new Error("backend entry is missing or changed since installation");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  assertBundleImports(bytes, sha256);
  return pathToFileURL(integrationCodeCache().materialize(integration.id, sha256, bytes)).href;
}

// Cache-bust a built-in's dynamic import by the entry file's mtime+size so a
// reload (`reloadIntegrations` — fired by extension install/update and credential
// set/delete) picks up CHANGED backend code WITHOUT restarting the API. ESM
// `import()` is keyed by URL and process-lifetime cached, so re-importing the
// same file URL returns the stale module — which is why a store update of an
// integration whose bundle path is unchanged otherwise silently keeps running
// the old code until a restart.
//
// Keying the bust on mtime+size (in dev AND prod) means an UNCHANGED file
// reuses the same URL → the cached module is returned, no new module is created;
// only a CHANGED file mints a new URL → a fresh import. The cost is that ESM
// modules are never garbage-collected, so each new URL leaks its (tiny,
// self-contained) module graph for the process lifetime — but the leak is now
// bounded to one module per actual code change (reloads with no code change,
// e.g. a credential rotation, reuse the cached URL and leak nothing), which over
// a process lifetime is negligible and well worth not requiring a restart.
function backendEntryImportSpecifier(entryPoint: string): string {
  const url = pathToFileURL(entryPoint);
  try {
    const stats = statSync(entryPoint);
    url.searchParams.set("v", `${stats.mtimeMs}-${stats.size}`);
  } catch {
    url.searchParams.set("v", Date.now().toString());
  }
  return url.href;
}

class LoadDeadlineError extends Error {
  constructor() {
    super(`Import and setup did not finish within ${SETUP_DEADLINE_MS / 1000} seconds`);
    this.name = "LoadDeadlineError";
  }
}

interface LoadDeadline {
  /** Settles as `step` does, unless the deadline passes first. */
  within<T>(step: () => Promise<T>): Promise<T>;
  clear(): void;
}

/**
 * The one deadline an installed integration's import and `setup` share, so a
 * bundle whose top-level `await` never settles is left out as a hung setup
 * is. When it passes, the scope is revoked at once, before anything the
 * integration scheduled can run, and the step in progress rejects with
 * `LoadDeadlineError`. A step that settles later is ignored, and no further
 * step starts.
 */
function startLoadDeadline(scope: IntegrationScope): LoadDeadline {
  let expired = false;
  let abandon: ((error: Error) => void) | undefined;
  const timer = setTimeout(() => {
    expired = true;
    scope.revoked = true;
    abandon?.(new LoadDeadlineError());
  }, SETUP_DEADLINE_MS);
  timer.unref?.();
  return {
    within<T>(step: () => Promise<T>): Promise<T> {
      if (expired) return Promise.reject(new LoadDeadlineError());
      return new Promise<T>((resolve, reject) => {
        abandon = reject;
        try {
          step().then(resolve, reject);
        } catch (error) {
          reject(error);
        }
      }).finally(() => {
        abandon = undefined;
      });
    },
    clear() {
      clearTimeout(timer);
    },
  };
}

/**
 * Runs an integration's `setup` in its scope. A setup still running after
 * `SETUP_WARNING_MS` is named in a warning, unless its integration was left
 * out by then.
 */
async function runSetup(
  integration: LoadedIntegration,
  scope: IntegrationScope,
  setup: () => void | Promise<void>,
  fastifyLog?: FastifyInstance["log"],
): Promise<void> {
  const warning = setTimeout(() => {
    if (scope.revoked) return;
    (fastifyLog ?? processLogger).warn(
      { integrationId: integration.id },
      `Integration ${integration.id} has not finished setting up after ${SETUP_WARNING_MS / 1000} seconds`,
    );
  }, SETUP_WARNING_MS);
  warning.unref?.();
  try {
    await runInIntegrationScope(scope, setup);
  } catch (error) {
    // Setup can include a credential in the exception text or stack. Keep the
    // integration and phase in diagnostics without retaining the thrown value.
    if (manifestDeclaresSecretFields(integration.manifest))
      throw new Error(
        `Integration ${integration.id} could not start. Check its settings and credentials.`,
      );
    throw error;
  } finally {
    clearTimeout(warning);
  }
}

/** The text of a value an integration threw; describing it cannot throw. */
export function errorMessage(error: unknown): string {
  return describeThrown(error);
}

/** Whether the load deadline ended the load; `instanceof` throws on some proxies. */
function isLoadDeadline(error: unknown): boolean {
  try {
    return error instanceof LoadDeadlineError;
  } catch {
    return false;
  }
}

/** The steps at which an integration's own code can fail. */
const LOAD_FAILURE_STEP: Record<Exclude<IntegrationLoadError["phase"], "platform">, string> = {
  import: "import",
  migrate: "migrate its database schema",
  setup: "set up",
  deadline: "import and set up in time",
};

/**
 * Applies the migrations of an integration whose manifest declares them,
 * before its code is imported. Their time does not count against the load
 * deadline, which a legitimate migration may outlast; the migration runner
 * bounds itself. The schema-ahead attention item is raised or resolved after
 * the migration transaction has committed, and a failure to do so does not
 * fail the load.
 */
async function migrateIntegration(integration: LoadedIntegration, hostLog: Logger): Promise<void> {
  if (integration.manifest.database?.migrations !== true) return;
  const { schemaAhead } = await applyExtensionMigrations({
    integrationId: integration.id,
    directory: integration.directory,
  });
  const key = schemaAheadAttentionKey(integration.id);
  try {
    if (schemaAhead) {
      await raiseAttention({
        key,
        severity: "warning",
        source: "extensions",
        code: "integration-schema-ahead",
        params: { name: integration.manifest.name || integration.id },
        title: `${integration.manifest.name || integration.id} runs against a newer database schema`,
        detail:
          "A later version of this extension migrated its tables, and the files were rolled back. Install a fixed version.",
      });
    } else {
      await resolveAttention(key);
    }
  } catch (error) {
    hostLog.warn(`Could not update the attention item ${key}`, {
      err: error,
      integrationId: integration.id,
    });
  }
}

/**
 * Brings the subject-data handler table in line with the generation that
 * just went live, then starts working through the erasures it allows. A
 * database failure is logged and does not fail the activation; the next
 * activation and the daily retention run, which syncs before it works
 * through the pending erasures, try again.
 */
export async function refreshSubjectDataHandlers(hostLog: Logger): Promise<void> {
  try {
    await syncSubjectHandlerTable();
  } catch (error) {
    hostLog.warn("Could not update the list of integrations with a subject-data handler", {
      err: error,
    });
  }
  runPendingErasures().catch((error: unknown) => {
    hostLog.warn("Processing pending erasures failed", { err: error });
  });
}

const CONFIG_REFUSAL_MAX_LENGTH = 300;

// Only the verified bundle of a live generation can opt in. Never import a
// loose file from the installed directory, or load disabled code for a save.
const installedValidators = new WeakMap<
  LoadedIntegration,
  {
    validate: ConfigValidator;
    extensionId?: string | null;
  }
>();

/** Check only the values being set. A save turning an integration off must always work. */
export async function integrationConfigRefusal(
  integration: LoadedIntegration,
  changes: Record<string, unknown>,
  extensionId?: string,
): Promise<string | null> {
  if (changes.enabled === false) return null;
  if (!integration.isBuiltIn) {
    const validator = installedValidators.get(integration);
    const scope = getIntegrationScope(integration);
    if (!validator || !scope || scope.revoked) return null;
    if (extensionId && validator.extensionId !== extensionId) return "Extension ownership changed";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { validate } = validator;
      await Promise.race([
        runInIntegrationScope(scope, async () =>
          validate(
            structuredClone(changes),
            structuredClone({ ...integration.config, ...changes }),
          ),
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Validation timed out")), 3000);
        }),
      ]);
      return null;
    } catch {
      // Untrusted exceptions can quote credentials or throw on inspection.
      return "The installed integration refused these settings";
    } finally {
      clearTimeout(timer);
    }
  }
  // Built-ins can check a change even when disabled, without running setup.
  const entryPoint = ["validate-config.ts", "validate-config.js"]
    .map((file) => join(integration.directory, file))
    .find((path) => existsSync(path));
  if (!entryPoint) return null;
  const mod = (await import(backendEntryImportSpecifier(entryPoint))) as {
    validateConfig?: ConfigValidator;
  };
  if (typeof mod.validateConfig !== "function") return null;
  try {
    await mod.validateConfig(
      structuredClone(changes),
      structuredClone({ ...integration.config, ...changes }),
    );
    return null;
  } catch (error) {
    return (errorMessage(error) || "The configuration was refused").slice(
      0,
      CONFIG_REFUSAL_MAX_LENGTH,
    );
  }
}

/**
 * Imports an integration's backend and runs its `setup`. A built-in's failure
 * is rethrown for the caller to handle. An installed integration that fails is
 * left out: it is recorded as failed and disabled, everything it registered is
 * undone, its shutdown handlers run, and the generation goes on without it.
 */
export async function loadIntegrationBackend(
  setupContext: IntegrationSetupContext,
  options: { hostLog: Logger; fastifyLog?: FastifyInstance["log"] },
): Promise<"loaded" | "left-out"> {
  const { integration, ctx, scope } = setupContext;
  const { hostLog, fastifyLog } = options;
  let phase: IntegrationLoadError["phase"] = "import";
  if (integration.isBuiltIn) {
    try {
      // Context construction precedes the per-integration failure boundary.
      // Refuse a bad operator endpoint here so unrelated integrations still load.
      if (setupContext.configurationError) {
        phase = "setup";
        throw new Error(setupContext.configurationError);
      }
      const entryPoint = resolveBuiltInBackendEntryPoint(integration.directory);
      phase = "migrate";
      await migrateIntegration(integration, hostLog);
      phase = "import";
      if (entryPoint) {
        const specifier = backendEntryImportSpecifier(entryPoint);
        const mod = (await runInIntegrationScope(scope, () => import(specifier))) as {
          setup?: SetupFunction;
        };
        phase = "setup";
        const { setup } = mod;
        if (typeof setup === "function")
          await runSetup(integration, scope, () => setup(ctx), fastifyLog);
      }
      setupContext.completeSetup();
      return "loaded";
    } catch (error) {
      integration.loadState = "failed";
      integration.loadError = { phase, message: errorMessage(error) };
      throw error;
    }
  }

  try {
    const specifier = await installedBackendImportSpecifier(integration);
    phase = "migrate";
    await migrateIntegration(integration, hostLog);
    phase = "import";
    if (specifier) {
      const deadline = startLoadDeadline(scope);
      // Only the import and `setup` run the integration's code in this
      // process. A migration runs in PostgreSQL and may take half an hour, so
      // a process stopped while it waits is not an exit its code caused.
      markIntegrationLoading(integration.id, "import");
      try {
        const mod = (await deadline.within(() =>
          runInIntegrationScope(scope, () => import(specifier)),
        )) as { setup?: SetupFunction; validateConfig?: ConfigValidator };
        phase = "setup";
        markIntegrationLoading(integration.id, "setup");
        const { setup } = mod;
        if (typeof setup === "function")
          await deadline.within(() =>
            runSetup(integration, scope, () => setup(publicIntegrationContext(ctx)), fastifyLog),
          );
        if (typeof mod.validateConfig === "function")
          installedValidators.set(integration, {
            validate: mod.validateConfig,
            extensionId: setupContext.extensionId,
          });
      } finally {
        deadline.clear();
        markIntegrationLoaded();
      }
    }
    phase = "setup";
    setupContext.completeSetup();
    return "loaded";
  } catch (error) {
    if (isLoadDeadline(error)) phase = "deadline";
    await setupContext.discardSetup();
    integration.enabled = false;
    integration.loadState = "failed";
    integration.loadError = { phase, message: errorMessage(error) };
    fastifyLog?.error(
      { err: error, integrationId: integration.id, phase },
      `Leaving out installed integration ${integration.id}: its backend failed to ${LOAD_FAILURE_STEP[phase]}`,
    );
    return "left-out";
  }
}

/**
 * Revokes every integration's scope and runs its shutdown handlers. Built-ins
 * run sequentially with the per-handler deadline; installed integrations run
 * side by side within `PROCESS_SHUTDOWN_BUDGET_MS`.
 */
export async function shutdownLoadedIntegrations(
  integrations: Iterable<LoadedIntegration>,
  hostLog: Logger,
): Promise<void> {
  const pending = new Set<string>();
  const installedRuns: Promise<void>[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budgetSpent = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      if (pending.size > 0) {
        const integrationIds = [...pending].sort();
        hostLog.warn(
          `Shutdown handlers of integrations ${integrationIds.join(", ")} did not finish within ${PROCESS_SHUTDOWN_BUDGET_MS / 1000} seconds in all; shutting down without them`,
          { integrationIds },
        );
      }
      resolve();
    }, PROCESS_SHUTDOWN_BUDGET_MS);
    timer.unref?.();
  });
  const builtIns: LoadedIntegration[] = [];
  for (const integration of integrations) {
    revokeIntegrationScope(integration);
    if (integration.isBuiltIn) {
      builtIns.push(integration);
      continue;
    }
    pending.add(integration.id);
    installedRuns.push(
      (async () => {
        for (const handler of integration.shutdownHandlers) {
          try {
            // A handler that throws at once fails like one whose promise rejects.
            await new Promise<void>((run) => run(handler()));
          } catch {
            // A failing handler does not keep the integration's others from running.
          }
        }
        pending.delete(integration.id);
      })(),
    );
  }
  try {
    for (const integration of builtIns)
      await runShutdownHandlers(integration, integration.shutdownHandlers, () => {}, hostLog);
    await Promise.race([Promise.all(installedRuns), budgetSpent]);
  } finally {
    clearTimeout(timer);
  }
}
