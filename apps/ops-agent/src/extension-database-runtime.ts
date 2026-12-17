import { join, resolve } from "node:path";
import { extensionRoleHelper } from "@openmapx/cli/extension-role-helper";
import { services } from "@openmapx/core/server";
import type { OpsRuntime } from "./runtime";

/** The process runner, with stdin, which keeps a password out of every argument list. */
type ExtensionDatabaseExecFile = (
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

/** `extensionDatabase.provision` and `extensionDatabase.remove`. */
export function installExtensionDatabaseRuntime(
  runtime: OpsRuntime,
  options: ExtensionDatabaseRuntimeOptions,
): void {
  // The provisioning reads the records two levels above the infra directory.
  if (resolve(options.infraDir) !== resolve(join(options.rootDir, "infra", "docker")))
    throw new Error("The extension database runtime needs the checkout's infra directory");
  const roleHelper = (signal: AbortSignal) =>
    extensionRoleHelper(
      async (args, settings) =>
        (await options.execFile("docker", args, { ...settings, signal })).stdout,
    );
  runtime["extensionDatabase.provision"] = (operation, context) =>
    services.provisionExtensionDatabaseRoles(
      options.infraDir,
      operation.extensionId,
      roleHelper(context.signal),
    );
  runtime["extensionDatabase.remove"] = (operation, context) =>
    services.removeExtensionDatabaseRoles(
      options.infraDir,
      {
        extensionId: operation.extensionId,
        ...(operation.roles ? { roles: operation.roles } : {}),
      },
      roleHelper(context.signal),
      options.uid,
    );
}
