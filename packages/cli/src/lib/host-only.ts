import { runsInAgent } from "./agent-integrations";

/**
 * Why `command` may not run here, or null. The operations agent's fixed CLI
 * is the same bundled CLI as the host's, so a command that replaces live data
 * refuses inside the agent before it takes a lease or a lock, reads a backup
 * or calls Docker. The host launcher and a source checkout run it.
 */
export function hostOnlyRefusal(command: string): string | null {
  return runsInAgent()
    ? `openmapx ${command} runs on the host only, never in the operations agent.`
    : null;
}
