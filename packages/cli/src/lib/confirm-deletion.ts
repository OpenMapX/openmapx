import { createInterface } from "node:readline/promises";
import { log } from "./output";

/**
 * A data deletion goes ahead with --yes, or after a "yes" typed at a
 * terminal. Without a terminal nobody can answer, so it is refused with the
 * flag that confirms it.
 */
export async function confirmDeletion(
  question: string,
  yes: boolean | undefined,
): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    log.err("This deletes data and cannot be undone. Re-run with --yes to confirm.");
    process.exitCode = 1;
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    if (answer === "y" || answer === "yes") return true;
    process.exitCode = 1;
    return false;
  } finally {
    rl.close();
  }
}
