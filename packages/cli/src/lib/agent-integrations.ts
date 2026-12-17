import { services as coreServices } from "@openmapx/core/server";

/**
 * Whether this is the operations agent's fixed CLI, inside its container. The
 * host's `openmapx` launcher runs the same bundled CLI from the same image,
 * but as the host CLI: it names itself in `OPENMAPX_LAUNCHER_VERSION`, which
 * the agent never sets.
 */
export function runsInAgent(): boolean {
  return (
    coreServices.embeddedBuiltInIntegrationManifests() !== null &&
    process.env.OPENMAPX_LAUNCHER_VERSION === undefined
  );
}
