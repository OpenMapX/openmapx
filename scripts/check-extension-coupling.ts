/**
 * Extension-coupling policy gate.
 *
 * OpenConditions ships its integrations and services as an installable store
 * extension. OpenMapX must not contain hard-coded imports, packages, routes,
 * environment variables, service identifiers, database roles, integration ids
 * or SQL schema calls that couple the platform to it.
 */
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export interface ForbiddenReference {
  line: number;
  match: string;
}

export interface RepositoryFinding extends ForbiddenReference {
  file: string;
}

const COUPLING_PATTERNS: readonly RegExp[] = [
  /@integrations\/(?:openconditions|crowd-reports)/g,
  /@openmapx\/(?:integration-openconditions|integration-crowd-reports|openconditions-contrib-client)/g,
  /\/api\/integrations\/(?:openconditions|crowd-reports)/g,
];

const SCHEMA_CALL_PATTERN = /\bconditions\.[a-z_]+\(/g;

const IDENTIFIER_PATTERNS: readonly RegExp[] = [
  /OPENCONDITIONS_[A-Z_]+/g,
  /openconditions-(?:ingest-heavy|ingest|contributions-api|federation)\b/g,
  /openconditions_(?:ingest|contributions)/g,
  /(["'])(?:openconditions|crowd-reports)\1/g,
];

const EXCLUDED_PREFIXES = [
  "docs/",
  "release-notes/",
  ".github/",
  "scripts/ci/extension-acceptance.json",
  "scripts/self-hosting-replay",
  "scripts/check-extension-coupling",
  // The host administers one known publisher's service; this file names it.
  "packages/core/src/services/conditions-administration.ts",
  // The publisher's own document, copied byte for byte.
  "packages/core/src/conditions-administration/schema/",
];

function normalizePath(file: string): string {
  return file.replaceAll("\\", "/");
}

function isInScope(file: string): boolean {
  const normalized = normalizePath(file);
  return !EXCLUDED_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function isTestOrFixtureFile(file: string): boolean {
  const normalized = normalizePath(file);
  if (/(?:^|\/)(?:__tests__|__fixtures__|fixtures)\//.test(normalized)) return true;
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return /\.test\.[^/]+$/.test(base);
}

function isShellOrSqlFile(file: string): boolean {
  const normalized = normalizePath(file);
  return normalized.endsWith(".sh") || normalized.endsWith(".sql");
}

export function forbiddenReferences(file: string, text: string): ForbiddenReference[] {
  if (!isInScope(file)) return [];

  const patterns: RegExp[] = [...COUPLING_PATTERNS];
  if (isShellOrSqlFile(file)) patterns.push(SCHEMA_CALL_PATTERN);
  if (!isTestOrFixtureFile(file)) patterns.push(...IDENTIFIER_PATTERNS);

  const findings: ForbiddenReference[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const lineText = lines[index] ?? "";
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      for (const match of lineText.matchAll(pattern)) {
        findings.push({ line: index + 1, match: match[0] });
      }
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

function isBinaryBuffer(buffer: Buffer): boolean {
  const probeLength = Math.min(buffer.length, 8192);
  for (let i = 0; i < probeLength; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function readRegularFileBuffer(absPath: string): Buffer | null {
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
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function scanRepository(root: string = ROOT): RepositoryFinding[] {
  const findings: RepositoryFinding[] = [];
  for (const file of listTrackedFiles(root)) {
    if (!isInScope(file)) continue;
    const buffer = readRegularFileBuffer(join(root, file));
    if (buffer === null || isBinaryBuffer(buffer)) continue;
    const text = buffer.toString("utf8");
    for (const finding of forbiddenReferences(file, text)) {
      findings.push({ file, ...finding });
    }
  }
  return findings;
}

function main(): void {
  const findings = scanRepository();
  if (findings.length > 0) {
    console.error(`Extension-coupling check failed (${findings.length} reference(s)):`);
    for (const finding of findings) {
      console.error(`  ${finding.file}:${finding.line}: ${finding.match}`);
    }
    console.error(
      "Fix: Remove hard-coded OpenConditions / crowd-reports identifiers, routes, schemas, or imports from OpenMapX core. Interact only through generic capability contracts and extension manifests (see docs/docs/developer/integration-system.md).",
    );
    process.exitCode = 1;
    return;
  }
  console.log("Extension-coupling check passed: 0 forbidden references found.");
}

const entrypoint = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (entrypoint === fileURLToPath(import.meta.url)) main();
