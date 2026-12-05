import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function codeLicenseWarnings(directory: string, license: string | undefined): string[] {
  const files = readdirSync(directory).filter((name) => {
    if (!/^(?:licen[cs]e|copying)(?:\.(?:md|txt))?$/i.test(name)) return false;
    const stats = lstatSync(join(directory, name));
    return (
      stats.isFile() && !stats.isSymbolicLink() && stats.nlink === 1 && stats.size <= 1024 * 1024
    );
  });
  const warnings =
    license && files.length === 0
      ? [
          `Manifest declares code licence ${license}, but no LICENSE, LICENCE or COPYING file exists. Add the full licence text and copyright holder before distributing.`,
        ]
      : [];
  for (const file of files) {
    if (readFileSync(join(directory, file), "utf8").includes("[year] [copyright holder]")) {
      warnings.push(
        `${file} still contains [year] [copyright holder]. Fill in the year and copyright holder before distributing.`,
      );
    }
  }
  return warnings;
}
