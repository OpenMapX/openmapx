import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { cliProcessOptions } from "./execution-deadline";

async function runDocker(
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; stdin?: string },
): Promise<string> {
  const result = await execa("docker", args, {
    ...cliProcessOptions(options.timeout),
    reject: false,
    maxBuffer: options.maxBuffer,
    ...(options.stdin === undefined ? {} : { input: options.stdin }),
  });
  if (result.exitCode !== 0)
    throw new Error(
      `The database role helper failed (exit ${result.exitCode}): ${String(result.stderr ?? "").trim()}`,
    );
  return String(result.stdout ?? "");
}

/** The fixed role helper in the PostGIS container. Only stdin carries the verifier. */
export function extensionRoleHelper(
  run: typeof runDocker = runDocker,
): services.ExtensionRoleHelper {
  const container = services.serviceContainerName(services.CORE_SERVICE_ID.postgis);
  return {
    run: async (args, options) =>
      run(
        [
          "exec",
          ...(options?.stdin === undefined ? [] : ["-i"]),
          container,
          services.EXTENSION_ROLES_HELPER,
          ...args,
        ],
        {
          timeout: options?.timeoutMs ?? services.EXTENSION_ROLE_PROVISION_TIMEOUT_MS,
          maxBuffer: 64 * 1024,
          ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
        },
      ),
  };
}
