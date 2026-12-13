import { runsInAgent } from "./agent-integrations";
import { completeCliCommand } from "./control-context";
import { log } from "./output";

/**
 * Why `command` may not run here, or null. The operations agent's fixed CLI
 * is the same bundled CLI as the host's, so a command that replaces live data
 * or chooses, fetches or launches software refuses inside the agent before it
 * takes a lease or a lock, reads a backup, changes the service selection or
 * calls Docker. The host launcher and a source checkout run it.
 */
export function hostOnlyRefusal(command: string): string | null {
  return runsInAgent()
    ? `openmapx ${command} runs on the host only, never in the operations agent.`
    : null;
}

/** Refuse before reading or changing the selection, taking a lease or calling Docker. */
export function refuseInAgent(command: string): void {
  const refusal = hostOnlyRefusal(command);
  if (refusal === null) return;
  log.err(refusal);
  completeCliCommand(1);
}
