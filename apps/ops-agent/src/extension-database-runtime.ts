import { join, resolve } from "node:path";
import { services } from "@openmapx/core/server";
import type { OpsRuntime } from "./runtime";

/** The process runner, with stdin, which keeps a password out of every argument list. */
export type ExtensionDatabaseExecFile = (
  file: string,
  args: readonly string[],
  options: { signal: AbortSignal; timeout: number; maxBuffer: number; stdin?: string },
) => Promise<{ stdout: string; stderr: string }>;

export interface ExtensionDatabaseRuntimeOptions {
  /** The checkout whose agent records name the roles; `infraDir` lies inside it. */
  rootDir: string;
  infraDir: string;
  /** Owner every role state file must have. */
  uid: number;
  execFile: ExtensionDatabaseExecFile;
}

const POSTGIS_CONTAINER = services.serviceContainerName(services.CORE_SERVICE_ID.postgis);

/** The fixed role helper in the database container, reached through `docker exec`. */
function roleHelper(
  execFile: ExtensionDatabaseExecFile,
  signal: AbortSignal,
): services.ExtensionRoleHelper {
  return {
    run: async (args, options) =>
      (
        await execFile(
          "docker",
          [
            "exec",
            ...(options?.stdin === undefined ? [] : ["-i"]),
            POSTGIS_CONTAINER,
            services.EXTENSION_ROLES_HELPER,
            ...args,
          ],
          {
            signal,
            timeout: options?.timeoutMs ?? services.EXTENSION_ROLE_PROVISION_TIMEOUT_MS,
            maxBuffer: 64 * 1024,
            ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
          },
        )
      ).stdout,
  };
}

/** `extensionDatabase.provision` and `extensionDatabase.remove`. */
export function installExtensionDatabaseRuntime(
  runtime: OpsRuntime,
  options: ExtensionDatabaseRuntimeOptions,
): void {
  // The provisioning reads the records two levels above the infra directory.
  if (resolve(options.infraDir) !== resolve(join(options.rootDir, "infra", "docker")))
    throw new Error("The extension database runtime needs the checkout's infra directory");
  runtime["extensionDatabase.provision"] = (operation, context) =>
    services.provisionExtensionDatabaseRoles(
      options.infraDir,
      operation.extensionId,
      roleHelper(options.execFile, context.signal),
    );
  runtime["extensionDatabase.remove"] = (operation, context) =>
    services.removeExtensionDatabaseRoles(
      options.infraDir,
      {
        extensionId: operation.extensionId,
        ...(operation.roles ? { roles: operation.roles } : {}),
      },
      roleHelper(options.execFile, context.signal),
      options.uid,
    );
}
