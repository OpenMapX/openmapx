/**
 * Code-hygiene policy gate.
 *
 * Deterministically enforces two prose conventions from CONTRIBUTING.md:
 * 1. No divider comments (`// ----` or `// ====`).
 * 2. No stale `eslint-disable` directives (this repository uses Biome).
 */
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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

const DIVIDER_COMMENT_PATTERN = /^\/\/\s*[-=─═]{4,}/;
const ESLINT_DISABLE_PATTERN = /(?:\/\/|\/\*)\s*eslint-disable(?:-next-line|-line)?\b/;
/** Text either rule could match. Few files hold any, and only those need reading token by token. */
const CANDIDATE_PATTERN = /eslint-disable|^[ \t]*\/\/\s*[-=─═]{4,}/m;

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let index = 0; index < source.length; index++) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function lineForOffset(lineStarts: readonly number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((lineStarts[mid] ?? 0) <= offset) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

function isWholeLineStart(source: string, lineStart: number, tokenStart: number): boolean {
  for (let index = lineStart; index < tokenStart; index++) {
    const ch = source.charCodeAt(index);
    if (ch !== 32 && ch !== 9) return false;
  }
  return true;
}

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
  if (!isInScope(file) || !CANDIDATE_PATTERN.test(source)) return [];
  const findings: CodeHygieneFinding[] = [];
  const variant =
    file.endsWith(".tsx") || file.endsWith(".jsx")
      ? ts.LanguageVariant.JSX
      : ts.LanguageVariant.Standard;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, variant, source);
  const lineStarts = buildLineStarts(source);

  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const start = scanner.getTokenStart();
      const text = scanner.getTokenText();
      const line = lineForOffset(lineStarts, start);
      const lineStart = lineStarts[line - 1] ?? 0;

      if (
        token === ts.SyntaxKind.SingleLineCommentTrivia &&
        isWholeLineStart(source, lineStart, start) &&
        DIVIDER_COMMENT_PATTERN.test(text)
      ) {
        findings.push({
          file,
          line,
          rule: "divider-comment",
          snippet: text.trim().slice(0, 80),
        });
      }

      if (ESLINT_DISABLE_PATTERN.test(text)) {
        findings.push({
          file,
          line,
          rule: "eslint-disable",
          snippet: text.trim().slice(0, 80),
        });
      }
    }
    token = scanner.scan();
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

function readRegularFileUtf8(absPath: string): string | null {
  let fd: number;
  try {
    fd = openSync(absPath, constants.O_RDONLY);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") return null;
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function scanCodeHygiene(root: string = ROOT): CodeHygieneFinding[] {
  const findings: CodeHygieneFinding[] = [];
  for (const file of listTrackedFiles(root)) {
    if (!isInScope(file)) continue;
    const source = readRegularFileUtf8(join(root, file));
    if (source === null) continue;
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
