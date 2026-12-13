import { isComponentId } from "@openmapx/core/component-id";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { databaseClientExec } from "../lib/database-session";
import { dockerCompose } from "../lib/docker";
import { cliProcessOptions } from "../lib/execution-deadline";
import { withHostTargets } from "../lib/host-effect";
import { openUpdateRefusal } from "../lib/open-update-guard";
import { log } from "../lib/output";
import { repoPaths } from "../lib/paths";
import { stackContainers } from "../release-helper/plan";
import { helperDocker } from "../release-helper/render";

const { CORE_SERVICE_ID, ServiceRegistry, isSafePostgresIdentifier } = coreServices;

/** The superuser and database the PostGIS manifest declares, checked as safe identifiers. */
async function postgisLogin(rootDir: string): Promise<{ user: string; database: string }> {
  const registry = new ServiceRegistry({ rootDir });
  await registry.load();
  const environment = registry.get(CORE_SERVICE_ID.postgis)?.manifest.container.environment ?? {};
  const user = environment.POSTGRES_USER;
  const database = environment.POSTGRES_DB;
  if (!isSafePostgresIdentifier(user) || !isSafePostgresIdentifier(database))
    throw new Error(
      "The PostGIS manifest declares no safe literal POSTGRES_USER and POSTGRES_DB values",
    );
  return { user, database };
}

/** Include recorded services this release can no longer run. Never trust a
 * database component id alone as authority to stop a container. */
function ownedServices(root: string, id: string): Set<string> {
  const { services, incompatible } = coreServices.loadRecordedCommunityState(root);
  const ids = [
    ...services.flatMap(({ service }) =>
      !service.isBuiltIn && service.extension?.id === id ? [service.manifest.id] : [],
    ),
    ...incompatible.flatMap((repo) => (repo.extensionId === id ? repo.serviceIds : [])),
  ];
  const builtIn = new Set<string>(coreServices.RELEASE_BUILT_IN_SERVICE_IDS);
  if (ids.some((target) => !isComponentId(target) || builtIn.has(target)))
    throw new Error("Cannot verify community service ownership");
  return new Set(ids);
}

/** Leave integrations out of the next startup and stop the verified service
 * containers without needing a working API. */
export async function disableExtensionOffline(id: string): Promise<number> {
  if (!isComponentId(id)) {
    log.err(`Not an extension id: ${JSON.stringify(id)}`);
    return 1;
  }
  const paths = repoPaths();
  try {
    const recorded = ownedServices(paths.root, id);
    return await withHostTargets(
      {
        kind: "extensions.disable",
        targets: [CORE_SERVICE_ID.postgis, CORE_SERVICE_ID.api, ...recorded],
        outcomeOf: (code) => (code === 0 ? "committed" : "contained"),
      },
      async () => {
        const refusal = openUpdateRefusal(paths.infraDir, "extensions disable");
        if (refusal) {
          log.err(refusal);
          return 1;
        }
        return disableUnderLease(id, paths, recorded);
      },
    );
  } catch (error) {
    log.err(`Offline disable could not finish: ${(error as Error).message}`);
    return 1;
  }
}

async function disableUnderLease(
  id: string,
  paths: ReturnType<typeof repoPaths>,
  recorded: ReadonlySet<string>,
): Promise<number> {
  const containers = await stackContainers(paths.infraDir);
  if (containers.filter((entry) => entry.serviceId === CORE_SERVICE_ID.postgis).length !== 1) {
    log.err("Cannot verify a single PostGIS container for this installation. Check the stack.");
    return 1;
  }
  const running = await dockerCompose([
    "ps",
    "--status=running",
    "--services",
    CORE_SERVICE_ID.postgis,
  ]);
  if (
    running.exitCode !== 0 ||
    !running.stdout.split("\n").some((line) => line.trim() === CORE_SERVICE_ID.postgis)
  ) {
    log.err("The database is not running. Recover PostgreSQL before retrying offline disable.");
    return 1;
  }
  const { user, database } = await postgisLogin(paths.root);
  const statement = `BEGIN;
CREATE TEMP TABLE _openmapx_target (id text NOT NULL) ON COMMIT DROP;
COPY _openmapx_target (id) FROM STDIN;
${id}
\\.
WITH disabled AS (
  UPDATE installed_extension e SET enabled = false, updated_at = now()
  FROM _openmapx_target t WHERE e.id = t.id AND e.installation_kind = 'catalog' RETURNING e.id
), logged AS (
  INSERT INTO admin_audit_log (action, target_type, target_id, details)
  SELECT 'extension.disable', 'extension', id, '{"origin":"host","offline":true}'::jsonb FROM disabled
  RETURNING target_id
)
SELECT json_build_object('id', target_id, 'services', ARRAY(
  SELECT component_id FROM installed_extension_component
  WHERE extension_id = target_id AND kind = 'service' ORDER BY component_id
)) FROM logged;
COMMIT;
`;
  const result = await execa(
    "docker",
    [
      ...coreServices.stackComposeArgs(paths),
      ...databaseClientExec(CORE_SERVICE_ID.postgis),
      "psql",
      "-U",
      user,
      "-d",
      database,
      "-v",
      "ON_ERROR_STOP=1",
      "-At",
      "-q",
    ],
    {
      ...cliProcessOptions(),
      cwd: paths.infraDir,
      env: coreServices.composeEnvironment(),
      extendEnv: false,
      reject: false,
      input: statement,
    },
  );
  if (result.exitCode !== 0) {
    log.err(
      `Could not disable ${id} (psql exit ${result.exitCode}); check PostgreSQL and retry offline disable`,
    );
    return 1;
  }
  if (!result.stdout.trim()) {
    log.err(`No installed extension ${id}`);
    return 1;
  }
  let stopping = false;
  try {
    const changed = JSON.parse(result.stdout);
    const current = ownedServices(paths.root, id);
    if (
      changed?.id !== id ||
      current.size !== recorded.size ||
      ![...current].every((target) => recorded.has(target)) ||
      !Array.isArray(changed.services) ||
      !changed.services.every(
        (target: unknown) => isComponentId(target) && recorded.has(target) && current.has(target),
      )
    )
      throw new Error("Cannot verify service ownership");
    // During an update the agent can start a service before the API records
    // it as an installed component. Cover every service confirmed by both
    // reads of the local records and protected by this lease.
    const targets = current;
    // The database call can outlive a container replacement. Recheck the
    // installation and act on the current full IDs only.
    const ids = (targets.size ? await stackContainers(paths.infraDir) : [])
      .filter((entry) => targets.has(entry.serviceId))
      .map(({ containerId }) => {
        if (!containerId) throw new Error("Missing container identity");
        return containerId;
      });
    if (ids.length > 0) {
      stopping = true;
      await helperDocker(["container", "stop", ...ids]);
    }
  } catch (error) {
    log.err(
      `${id} is disabled in the database, but ${stopping ? "the container stop failed" : "service ownership could not be verified"}. Services may still be running. Check the stack and retry the offline disable. Restart the API to unload integrations.`,
    );
    if (stopping) throw error;
    return 1;
  }
  log.ok(`Disabled ${id}; restart the api service to unload it`);
  return 0;
}
