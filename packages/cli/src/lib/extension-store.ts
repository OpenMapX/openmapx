import { closeSync, constants, fsyncSync, openSync } from "node:fs";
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
