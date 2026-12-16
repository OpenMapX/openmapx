import { services } from "@openmapx/core/server";

/** The fixed role helper in the PostGIS container. Only stdin carries the verifier. */
export function extensionRoleHelper(
  run: (
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; stdin?: string },
  ) => Promise<string>,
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
