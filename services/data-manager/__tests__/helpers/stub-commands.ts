import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { vi } from "vitest";

/**
 * Puts one shell script per name first on `PATH`, under `directory`. Undo the
 * `PATH` change with `vi.unstubAllEnvs()`.
 */
export function stubCommands(directory: string, scripts: Record<string, string>): void {
  const bin = join(directory, "bin");
  mkdirSync(bin, { recursive: true });
  for (const [name, script] of Object.entries(scripts)) {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\n${script}\n`);
    chmodSync(path, 0o755);
  }
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
}
