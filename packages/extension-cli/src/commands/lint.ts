import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { build } from "esbuild";
import { backendEsbuildOptions } from "../build/backend.js";
import {
  findDeprecatedUse,
  formatDeprecationMessage,
  listSdkSources,
} from "../lint/deprecations.js";
import { type CacheWriteException, findDirectCacheWrites } from "../policy/cache-writes.js";
import {
  findProviderHttpFindings,
  PROVIDER_HTTP_ADVICE,
  type ProviderHttpException,
  type ProviderHttpExceptions,
  type ProviderHttpRule,
} from "../policy/provider-http.js";

export interface LintFinding {
  file: string;
  line: number;
  rule: "provider-http" | "cache-write" | "deprecated-api";
  message: string;
  severity: "error" | "warning";
}

export interface LintResult {
  backendScanned: boolean;
  findings: LintFinding[];
  errorCount: number;
  warningCount: number;
}

const DEFAULT_BACKEND_ENTRIES = [
  "src/backend/index.ts",
  "src/backend/index.mts",
  "src/backend/index.js",
  "src/backend/index.mjs",
] as const;

const PROVIDER_HTTP_RULES: readonly ProviderHttpRule[] = [
  "raw-fetch",
  "credentialed-fetch-json",
  "null-island",
];

const SCANNABLE_SOURCE_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

function isVirtualInput(inputPath: string): boolean {
  return /^[a-zA-Z0-9_-]{2,}:/.test(inputPath);
}

interface LintExceptions {
  providerHttp: ProviderHttpExceptions;
  cacheWrites: Record<string, CacheWriteException>;
}

function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseExceptionEntry(value: unknown, keyPath: string): ProviderHttpException {
  if (!isPlainRecord(value)) {
    throw new Error(`Invalid openmapx-lint.json: "${keyPath}" must be an object.`);
  }
  for (const key of Object.keys(value)) {
    if (key !== "count" && key !== "reason") {
      throw new Error(`Invalid openmapx-lint.json: unknown key "${keyPath}.${key}".`);
    }
  }
  const { count, reason } = value;
  if (typeof count !== "number" || !Number.isInteger(count) || count <= 0) {
    throw new Error(`Invalid openmapx-lint.json: "${keyPath}.count" must be a positive integer.`);
  }
  if (typeof reason !== "string" || reason.trim().length === 0) {
    throw new Error(`Invalid openmapx-lint.json: "${keyPath}.reason" must be a non-empty string.`);
  }
  return { count, reason };
}

function parseExceptionMap(value: unknown, keyPath: string): Record<string, ProviderHttpException> {
  if (!isPlainRecord(value)) {
    throw new Error(`Invalid openmapx-lint.json: "${keyPath}" must be an object.`);
  }
  const result: Record<string, ProviderHttpException> = {};
  for (const [fileKey, entry] of Object.entries(value)) {
    result[fileKey] = parseExceptionEntry(entry, `${keyPath}.${fileKey}`);
  }
  return result;
}

function readLintExceptions(absSource: string): LintExceptions {
  const empty: LintExceptions = {
    providerHttp: {
      "raw-fetch": {},
      "credentialed-fetch-json": {},
      "null-island": {},
    },
    cacheWrites: {},
  };
  const configPath = join(absSource, "openmapx-lint.json");
  if (!existsSync(configPath)) return empty;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (err) {
    throw new Error(
      `Invalid openmapx-lint.json: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new Error("Invalid openmapx-lint.json: root value must be an object.");
  }
  for (const key of Object.keys(parsed)) {
    if (key !== "providerHttp" && key !== "cacheWrites") {
      throw new Error(`Invalid openmapx-lint.json: unknown key "${key}".`);
    }
  }

  const providerHttp: Record<ProviderHttpRule, Record<string, ProviderHttpException>> = {
    "raw-fetch": {},
    "credentialed-fetch-json": {},
    "null-island": {},
  };
  if (parsed.providerHttp !== undefined) {
    if (!isPlainRecord(parsed.providerHttp)) {
      throw new Error('Invalid openmapx-lint.json: "providerHttp" must be an object.');
    }
    for (const ruleKey of Object.keys(parsed.providerHttp)) {
      if (!PROVIDER_HTTP_RULES.includes(ruleKey as ProviderHttpRule)) {
        throw new Error(`Invalid openmapx-lint.json: unknown key "providerHttp.${ruleKey}".`);
      }
      const rule = ruleKey as ProviderHttpRule;
      providerHttp[rule] = parseExceptionMap(parsed.providerHttp[rule], `providerHttp.${rule}`);
    }
  }

  const cacheWrites =
    parsed.cacheWrites !== undefined ? parseExceptionMap(parsed.cacheWrites, "cacheWrites") : {};

  return { providerHttp, cacheWrites };
}

function manifestDeclaresBackendEntry(absSource: string): boolean {
  const manifestPath = join(absSource, "manifest.json");
  if (!existsSync(manifestPath)) return false;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(`Invalid manifest.json: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainRecord(raw)) {
    throw new Error("Invalid manifest.json: root value must be an object.");
  }
  if (!isPlainRecord(raw.backend)) return false;
  return typeof raw.backend.entry === "string" && raw.backend.entry.length > 0;
}

function resolveBackendEntry(absSource: string, explicitEntry?: string): string | null {
  const declaresBackend = manifestDeclaresBackendEntry(absSource);
  if (explicitEntry !== undefined) {
    const absEntry = resolve(absSource, explicitEntry);
    if (!existsSync(absEntry)) {
      if (declaresBackend) {
        throw new Error(
          `manifest.json declares backend.entry but ${explicitEntry} does not exist.`,
        );
      }
      throw new Error(`Backend entry does not exist: ${explicitEntry}`);
    }
    return absEntry;
  }

  for (const candidate of DEFAULT_BACKEND_ENTRIES) {
    const absEntry = resolve(absSource, candidate);
    if (existsSync(absEntry)) return absEntry;
  }

  if (declaresBackend) {
    throw new Error(
      `manifest.json declares backend.entry but ${DEFAULT_BACKEND_ENTRIES[0]} does not exist.`,
    );
  }
  return null;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function resolveBackendModules(
  absSource: string,
  absBackendEntry: string,
): Promise<Map<string, string>> {
  const relEntry = toPosixPath(relative(absSource, absBackendEntry));
  const result = await build(
    backendEsbuildOptions({
      absSource,
      entry: relEntry,
      write: false,
    }),
  );
  const modules = new Map<string, string>();
  const inputs = result.metafile?.inputs ?? {};
  for (const inputPath of Object.keys(inputs).sort(compareCodeUnit)) {
    if (isVirtualInput(inputPath)) continue;
    const relPath = toPosixPath(inputPath);
    if (relPath.split("/").includes("node_modules")) continue;
    if (!SCANNABLE_SOURCE_EXTENSION.test(relPath)) continue;
    const absFile = resolve(absSource, inputPath);
    if (!existsSync(absFile)) continue;
    modules.set(relPath, readFileSync(absFile, "utf8"));
  }
  return modules;
}

export async function runLint(options: {
  source: string;
  backendEntry?: string;
  strict?: boolean;
}): Promise<LintResult> {
  const resolvedSource = resolve(options.source);
  if (!existsSync(resolvedSource)) {
    throw new Error(`Source directory does not exist: ${options.source}`);
  }
  if (!statSync(resolvedSource).isDirectory()) {
    throw new Error(`Source path is not a directory: ${options.source}`);
  }
  const absSource = realpathSync(resolvedSource);
  const exceptions = readLintExceptions(absSource);
  const findings: LintFinding[] = [];

  const absBackendEntry = resolveBackendEntry(absSource, options.backendEntry);
  const files = listSdkSources(absSource);
  if (absBackendEntry === null && files.length === 0) {
    throw new Error(
      `Nothing to lint in ${options.source}: no backend entry and no TypeScript or JSX files under src/.`,
    );
  }

  if (absBackendEntry !== null) {
    const modules = await resolveBackendModules(absSource, absBackendEntry);
    if (modules.size === 0) {
      throw new Error("No backend module was scanned.");
    }

    const httpSeen = new Set<string>();
    const cacheSeen = new Set<string>();

    for (const [relPath, text] of modules) {
      const byRule = new Map<ProviderHttpRule, { line: number; text: string }[]>();
      for (const finding of findProviderHttpFindings(text, relPath)) {
        const list = byRule.get(finding.rule) ?? [];
        list.push({ line: finding.line, text: finding.text });
        byRule.set(finding.rule, list);
      }
      for (const [rule, ruleFindings] of byRule) {
        httpSeen.add(`${rule}\0${relPath}`);
        const exception = exceptions.providerHttp[rule][relPath];
        if (exception?.count === ruleFindings.length) continue;
        for (const item of ruleFindings) {
          const message = exception
            ? `${PROVIDER_HTTP_ADVICE[rule]} (exception allows ${exception.count}, found ${ruleFindings.length}): ${item.text}`
            : `${PROVIDER_HTTP_ADVICE[rule]}: ${item.text}`;
          findings.push({
            file: relPath,
            line: item.line,
            rule: "provider-http",
            message,
            severity: "error",
          });
        }
      }

      const writes = findDirectCacheWrites(text, relPath);
      if (writes.length > 0) {
        cacheSeen.add(relPath);
        const exception = exceptions.cacheWrites[relPath];
        if (exception?.count !== writes.length) {
          for (const write of writes) {
            const message = exception
              ? `writes the integration cache directly (exception allows ${exception.count}, found ${writes.length}): ${write.text}`
              : `writes the integration cache directly. Capture a writer with captureCacheWriter before the upstream request, or use withCache: ${write.text}`;
            findings.push({
              file: relPath,
              line: write.line,
              rule: "cache-write",
              message,
              severity: "error",
            });
          }
        }
      }
    }

    for (const rule of PROVIDER_HTTP_RULES) {
      for (const path of Object.keys(exceptions.providerHttp[rule])) {
        if (!modules.has(path)) {
          findings.push({
            file: path,
            line: 1,
            rule: "provider-http",
            message: `${path} is listed as a ${rule} exception but is not scanned.`,
            severity: "error",
          });
        } else if (!httpSeen.has(`${rule}\0${path}`)) {
          findings.push({
            file: path,
            line: 1,
            rule: "provider-http",
            message: `${path} has no ${rule} findings any more; remove its exception.`,
            severity: "error",
          });
        }
      }
    }

    for (const path of Object.keys(exceptions.cacheWrites)) {
      if (!modules.has(path)) {
        findings.push({
          file: path,
          line: 1,
          rule: "cache-write",
          message: `${path} is listed as an exception but does not exist.`,
          severity: "error",
        });
      } else if (!cacheSeen.has(path)) {
        findings.push({
          file: path,
          line: 1,
          rule: "cache-write",
          message: `${path} no longer writes the cache directly; remove its exception.`,
          severity: "error",
        });
      }
    }
  }

  const { uses, warnings } = findDeprecatedUse({
    source: absSource,
    files,
    members: true,
  });
  for (const warning of warnings) {
    findings.push({
      file: "package.json",
      line: 1,
      rule: "deprecated-api",
      message: warning,
      severity: options.strict ? "error" : "warning",
    });
  }
  for (const use of uses) {
    findings.push({
      file: use.file,
      line: use.line,
      rule: "deprecated-api",
      message: formatDeprecationMessage(use),
      severity: options.strict ? "error" : "warning",
    });
  }

  findings.sort(
    (a, b) =>
      compareCodeUnit(a.file, b.file) ||
      a.line - b.line ||
      compareCodeUnit(a.rule, b.rule) ||
      compareCodeUnit(a.message, b.message),
  );

  let errorCount = 0;
  let warningCount = 0;
  for (const finding of findings) {
    if (finding.severity === "error") errorCount += 1;
    else warningCount += 1;
  }

  return { backendScanned: absBackendEntry !== null, findings, errorCount, warningCount };
}
