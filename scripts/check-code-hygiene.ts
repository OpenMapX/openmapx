/**
 * Code-hygiene policy gate.
 *
 * Checks source comments and punctuation in project text.
 */
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export type CodeHygieneRule = "divider-comment" | "eslint-disable" | "prose-dash";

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
// Only tokenize files that could contain a divider or stale directive.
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

// Scan text directly. A separator can occur in a comment, JSX, a catalogue,
// Markdown or a native string, including in files outside the TS workspaces.
const TEXT_FILE =
  /(?:^|\/)(?:Dockerfile|[^/]+\.(?:[cm]?[jt]sx?|jsonc?|mdx?|ya?ml|html?|css|scss|swift|kts?|java|py|sh|bash|sql|toml|conf|example|grit|xml|strings|txt|graphql))$/;
const DASH = /[–—]|&(?:[mn]dash|#(?:0*821[12]|[xX]0*201[34]));|\\u(?:201[34]|\{0*201[34]\})/;
const EXTERNAL_TEXT = new Set([
  "apps/web/AGENTS.md", // Next.js rewrites this file.
  "packages/otp-client/schema/gtfs-2.10.graphql",
  "packages/brands/src/data/brands-index.json",
  "services/data-manager/__tests__/ambient-places/landmark-corpus.json",
  "docs/src/integrations.json", // Generated from the checked manifests and translations.
]);

function checksProse(file: string): boolean {
  return (
    TEXT_FILE.test(file) &&
    !EXTERNAL_TEXT.has(file) &&
    !/(?:^|\/)(?:generated|dist|vendor|eval\/reports)\//.test(file) &&
    !/(?:^|\/)(?:__fixtures__|fixtures)\/.*\.(?:json|txt|xml|csv)$/.test(file) &&
    !file.includes(".generated.") &&
    !file.endsWith("pnpm-lock.yaml") &&
    file !== "scripts/check-code-hygiene.ts" &&
    file !== "scripts/check-code-hygiene.test.ts"
  );
}

// Test inputs and expected output preserve real names, archived labels and
// punctuation under test. Keep checking comments and test descriptions.
function isTestData(file: string, line: string): boolean {
  return (
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) &&
    !/^\s*(?:\*|\/\/)|\/\*|(?:^|\s)\/\/|\b(?:describe|it|test)(?:\.\w+)*\s*\(/.test(line) &&
    /["'`]/.test(line)
  );
}

// Match only the notation itself so an unrelated dash on the same line still fails.
function hasProseDash(file: string, line: string, previousLine: string): boolean {
  if (!DASH.test(line) || isTestData(file, line)) return false;
  // A range of formatted amounts can span two lines. Keep ordinary joins in scope.
  if (
    /^\s*\.join\("–"\),?\s*$/.test(line) &&
    /\.map\(\(\w+\) => formatMoney\([^)]+\)\)$/.test(previousLine)
  ) {
    return false;
  }
  if (file.startsWith("packages/air-quality/src/data/standards/") && /^\s*"title":/.test(line)) {
    return false; // Published document titles.
  }
  if (file === "apps/web/scripts/generate-license-notices.mjs" && line.startsWith("– ")) {
    return false; // Verbatim Foursquare notice.
  }
  const prose = line
    // A quoted dash can stand for a missing value, but joining labels with it is prose.
    .replace(/(?<!\.join\(\s*|\+\s*)(["'`])[–—]\1(?!\s*\+)/g, "")
    .replace(/^\s*[–—]\s*$|>—<|\|\s*—\s*(?=\|)|\{label\} –"/g, "")
    // Numeric, weekday and time ranges, including ICU translations.
    .replace(/\d(?: ?(?:AM|PM|min|Min\.|h))? *– *(?=\d)/g, "")
    .replace(/\{(?:min|from|start)(?:, number)?\} *– *(?=\{(?:max|to|end)(?:, number)?\}|\d)/g, "")
    .replace(/\b(?:Mo–Fr|Mo–Sa|Mon–Fri|Mon–Sun)\b/g, "")
    // Formatted times, years and zoom levels in JSX and templates.
    .replace(/\bstartTime\} – (?=\$?\{endTime\})/g, "")
    .replace(/\bdeparture\} – (?=\$?\{arrival\})/g, "")
    .replace(/\b(?:minZoom|first|last|start)\}–(?=\$?\{)/g, "")
    .replace(
      /\} *– *(?=\$?\{(?:clockOf|time|at|fmt\.time|hhmm|formatInstant|input\.formatDate)\()/g,
      "",
    )
    .replace(/dateFrom \?\? "…"\} – (?=\$\{grant\.dateTo)/g, "")
    .replace(/(?:stop\.departure \? |\[onset, expires\]\.filter\(Boolean\)\.join\()" – "/g, "")
    .replace(/transitClockText\([^–—]*\)\} –\{" "\}/g, "")
    // Delimiters in input parsers and legacy records.
    .replace(/\[(?:\/–-|;,–|-–|–—)\]|\/–\/gu|\.(?:split|startsWith)\(" — "\)/g, "")
    // Published licence names and notices keep their original spelling.
    .replace(
      /Datenlizenz Deutschland – Zero – Version 2\.0|Open Government Licence – Canada|\) — Noto Sans/g,
      "",
    );
  return DASH.test(prose);
}

function proseFindings(file: string, source: string): CodeHygieneFinding[] {
  const findings: CodeHygieneFinding[] = [];
  if (!DASH.test(source) || !checksProse(file)) return findings;
  const lines = source.split("\n");
  for (const [index, line] of lines.entries()) {
    if (hasProseDash(file, line, lines[index - 1] ?? "")) {
      findings.push({
        file,
        line: index + 1,
        rule: "prose-dash",
        snippet: line
          .slice(Math.max(0, line.search(DASH) - 48))
          .trim()
          .slice(0, 100),
      });
    }
  }
  return findings;
}

function checksComments(file: string): boolean {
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
  const findings = proseFindings(normalizePath(file), source);
  if (!checksComments(file) || !CANDIDATE_PATTERN.test(source)) return findings;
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
    if (!checksComments(file) && !checksProse(file)) continue;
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
      "Remove divider comments and stale eslint-disable directives. Rewrite prose with sentences, commas or parentheses instead of em or en dashes. See CONTRIBUTING.md.",
    );
    process.exitCode = 1;
    return;
  }
  console.log("Code-hygiene check passed.");
}

const entrypoint = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (entrypoint === fileURLToPath(import.meta.url)) main();
