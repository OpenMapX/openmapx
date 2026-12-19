/**
 * Code-hygiene policy gate.
 *
 * Deterministically enforces two prose conventions from CONTRIBUTING.md:
 * 1. No divider comments (`// ----` or `// ====`).
 * 2. No stale `eslint-disable` directives (this repository uses Biome).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export type CodeHygieneRule = "divider-comment" | "eslint-disable";

export interface CodeHygieneFinding {
  file: string;
  line: number;
  rule: CodeHygieneRule;
  snippet: string;
}

const SCANNED_PREFIXES = ["apps/", "packages/", "integrations/", "services/", "scripts/"] as const;
const SCANNED_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts"] as const;

const DIVIDER_COMMENT_PATTERN = /^\s*\/\/\s*[-=─═]{4,}/;
const ESLINT_DISABLE_PATTERN = /(?:\/\/|\/\*)\s*eslint-disable(?:-next-line|-line)?\b/;

function normalizePath(file: string): string {
  return file.replaceAll("\\", "/");
}

function isInScope(file: string): boolean {
  const normalized = normalizePath(file);
  if (!SCANNED_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return false;
  if (!SCANNED_EXTENSIONS.some((ext) => normalized.endsWith(ext))) return false;
  if (normalized.endsWith(".d.ts")) return false;
  if (
    normalized.includes("/__fixtures__/") ||
    normalized.includes("/generated/") ||
    normalized.includes(".generated.")
  ) {
    return false;
  }
  // This gate and its tests intentionally contain pattern literals.
  if (
    normalized === "scripts/check-code-hygiene.ts" ||
    normalized === "scripts/check-code-hygiene.test.ts"
  ) {
    return false;
  }
  return true;
}

export function findCodeHygieneFindings(file: string, source: string): CodeHygieneFinding[] {
  if (!isInScope(file)) return [];
  const findings: CodeHygieneFinding[] = [];
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const lineText = lines[index] ?? "";
    if (DIVIDER_COMMENT_PATTERN.test(lineText)) {
      findings.push({
        file,
        line: index + 1,
        rule: "divider-comment",
        snippet: lineText.trim().slice(0, 80),
      });
    }
    if (ESLINT_DISABLE_PATTERN.test(lineText)) {
      findings.push({
        file,
        line: index + 1,
        rule: "eslint-disable",
        snippet: lineText.trim().slice(0, 80),
      });
    }
  }
  return findings;
}

function listTrackedFiles(root: string): string[] {
  const output = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return output.split("\0").filter(Boolean);
}

export function scanCodeHygiene(root: string = ROOT): CodeHygieneFinding[] {
  const findings: CodeHygieneFinding[] = [];
  for (const file of listTrackedFiles(root)) {
    if (!isInScope(file)) continue;
    const absPath = join(root, file);
    if (!existsSync(absPath) || !statSync(absPath).isFile()) continue;
    const source = readFileSync(absPath, "utf8");
    findings.push(...findCodeHygieneFindings(file, source));
  }
  return findings;
}

function main(): void {
  const findings = scanCodeHygiene();
  if (findings.length > 0) {
    console.error(`Code-hygiene check failed (${findings.length} finding(s)):`);
    for (const finding of findings) {
      console.error(`  ${finding.file}:${finding.line} [${finding.rule}]: ${finding.snippet}`);
    }
    console.error(
      "Fix: Remove divider comments (`// ----` / `// ====`) — use plain comments or split large files into modules — and replace any `eslint-disable` comments by fixing the root cause or using a reasoned `biome-ignore` when genuinely required.",
    );
    process.exitCode = 1;
    return;
  }
  console.log("Code-hygiene check passed: 0 divider comments or eslint-disable directives found.");
}

const entrypoint = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (entrypoint === fileURLToPath(import.meta.url)) main();
