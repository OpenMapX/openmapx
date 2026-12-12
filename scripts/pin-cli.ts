import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";

/** Plain console output: maintainer scripts run from the repository root, without the CLI's packages. */
export const pinLog = {
  info: (message: string) => console.log(message),
  ok: (message: string) => console.log(`✓ ${message}`),
  warn: (message: string) => console.error(`⚠ ${message}`),
  err: (message: string) => console.error(`✗ ${message}`),
  dim: (message: string) => console.log(message),
};

export async function promptConfirm(question: string, action: "pin" | "bump"): Promise<boolean> {
  if (!process.stdin.isTTY) {
    pinLog.err(`Refusing to ${action} non-interactively. Re-run with --yes to skip confirmation.`);
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

export async function resolveLockedBy(): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)("git", ["config", "user.email"]);
    const email = stdout.trim();
    if (email) return email;
  } catch {
    // Fall through to the environment fallback.
  }
  return process.env.USER ?? "unknown";
}
