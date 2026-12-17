import { closeSync, constants, existsSync, fsyncSync, openSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { OPS_PUBLIC_ERROR_MESSAGES } from "@openmapx/core/ops";

const MAX_PROBLEMS = 64;
const MAX_PROBLEM_LENGTH = 1_024;

/** A pending transaction must settle before another writer can proceed. */
export class OpsAgentBusyError extends Error {
  constructor() {
    super(OPS_PUBLIC_ERROR_MESSAGES.busy);
    this.name = "OpsAgentBusyError";
  }
}

export function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function boundedProblems(problems: string[]): string[] {
  return problems
    .slice(0, MAX_PROBLEMS)
    .map((problem) =>
      problem.length > MAX_PROBLEM_LENGTH
        ? `${problem.slice(0, MAX_PROBLEM_LENGTH - 1)}…`
        : problem,
    );
}

/** A dead recursive delete must never present as a replaced installed checkout.
 * The pending parent names the child's transaction on every retry. */
export function retireChild(path: string, transactionId?: string) {
  if (!transactionId) return rmSync(path, { recursive: true, force: true });
  if (!/^(?:itx1|txn1)_[a-f0-9]{24}$/.test(transactionId)) throw Error("Invalid transaction id");
  const directory = dirname(path);
  const retired = join(directory, `.removed-${transactionId}`);
  if (existsSync(path)) {
    if (existsSync(retired)) throw Error("A removed extension component was replaced");
    renameSync(path, retired);
    syncDirectory(directory);
  }
  rmSync(retired, { recursive: true, force: true });
}
