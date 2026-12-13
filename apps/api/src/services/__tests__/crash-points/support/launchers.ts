/** A launcher container that runs: the CLI the launcher script ran, or a
 * re-execution of it, with the operator command it runs for. */
export interface RunningLauncher {
  containerId: string;
  /** The operator command whose shim started it, through either launcher level, or null. */
  commandId: string | null;
}

/**
 * The launcher containers of one operator command, oldest first: the ones its
 * launcher script and its re-executions started, never another command's,
 * whichever started last. Its kill signals the newest of them, the one doing
 * the work after a re-execution; its timeout kills them all, newest first.
 */
export function commandLaunchers<T extends RunningLauncher>(
  launchers: readonly T[],
  commandId: string,
): T[] {
  return launchers.filter((launcher) => launcher.commandId === commandId);
}
