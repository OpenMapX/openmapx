import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { BACKEND_ENTRY_PATH, WEB_ENTRY_PATH } from "@openmapx/extension-contracts/archive";
import { type BundleReport, buildBackend } from "../build/backend.js";
import { type BuildManifest, readBuildManifest } from "../build/manifest.js";
import { buildWeb } from "../build/web.js";
import {
  findDeprecatedUse,
  formatDeprecationMessage,
  listSrcTypeScriptFiles,
} from "../lint/deprecations.js";

const DEFAULT_BACKEND_ENTRY = "src/backend/index.ts";
const DEFAULT_WEB_ENTRY = "src/web/index.tsx";

export interface BuildOptions {
  source: string;
  backendEntry?: string;
  webEntry?: string;
  minify?: boolean;
  sourcemap?: boolean;
  onLog?: (line: string) => void;
}

export interface BuildResult {
  backend?: BundleReport;
  web?: BundleReport;
}

function formatSummary(report: BundleReport): string {
  const bundled = report.bundledPackages.length > 0 ? report.bundledPackages.join(", ") : "none";
  return `${report.outFile}  ${report.bytes} bytes  sha256 ${report.sha256}  bundled: ${bundled}`;
}

function checkBackendPlan(
  absSource: string,
  manifest: BuildManifest,
  backendEntry: string,
): boolean {
  const sourceExists = existsSync(resolve(absSource, backendEntry));
  if (manifest.backendEntry && !sourceExists) {
    throw new Error(`manifest.json declares backend.entry but ${backendEntry} does not exist.`);
  }
  if (!manifest.backendEntry && sourceExists) {
    throw new Error(
      `${backendEntry} exists but manifest.json does not declare "backend": { "entry": "${BACKEND_ENTRY_PATH}" }.`,
    );
  }
  return manifest.backendEntry;
}

export async function runBuild(options: BuildOptions): Promise<BuildResult> {
  const absSource = resolve(options.source);
  rmSync(resolve(absSource, BACKEND_ENTRY_PATH), { force: true });
  rmSync(resolve(absSource, `${BACKEND_ENTRY_PATH}.map`), { force: true });
  rmSync(resolve(absSource, WEB_ENTRY_PATH), { force: true });
  rmSync(resolve(absSource, `${WEB_ENTRY_PATH}.map`), { force: true });
  const manifest = readBuildManifest(absSource);
  const backendEntry = options.backendEntry ?? DEFAULT_BACKEND_ENTRY;
  const shouldBuildBackend = checkBackendPlan(absSource, manifest, backendEntry);
  const webEntry =
    options.webEntry ??
    (existsSync(resolve(absSource, DEFAULT_WEB_ENTRY))
      ? DEFAULT_WEB_ENTRY
      : existsSync(resolve(absSource, "src/web/index.ts"))
        ? "src/web/index.ts"
        : DEFAULT_WEB_ENTRY);
  const webSourceExists = existsSync(resolve(absSource, webEntry));
  if (manifest.webEntry && !webSourceExists) {
    throw new Error(`manifest.json declares frontend.entry but ${webEntry} does not exist.`);
  }
  if (!manifest.webEntry && webSourceExists) {
    throw new Error(
      `${webEntry} exists but manifest.json does not declare "frontend": { "entry": "${WEB_ENTRY_PATH}" }.`,
    );
  }

  if (!manifest.backendEntry && !manifest.webEntry) {
    throw new Error(
      "Nothing to build: manifest.json declares neither backend.entry nor frontend.entry.",
    );
  }

  const result: BuildResult = {};

  if (shouldBuildBackend) {
    const report = await buildBackend({
      source: absSource,
      entry: backendEntry,
      sourcemap: options.sourcemap ?? false,
    });
    for (const warning of report.warnings) {
      options.onLog?.(`warning: ${warning}`);
    }
    options.onLog?.(formatSummary(report));
    result.backend = report;
  }

  if (manifest.webEntry) {
    const report = await buildWeb({
      source: absSource,
      entry: webEntry,
      integrationId: manifest.id,
      minify: options.minify ?? true,
      sourcemap: options.sourcemap ?? false,
    });
    for (const warning of report.warnings) options.onLog?.(`warning: ${warning}`);
    options.onLog?.(formatSummary(report));
    result.web = report;
  }

  try {
    const srcFiles = listSrcTypeScriptFiles(absSource);
    if (srcFiles.length > 0) {
      const { uses, warnings } = findDeprecatedUse({
        source: absSource,
        files: srcFiles,
        members: false,
      });
      for (const warning of warnings) {
        options.onLog?.(`warning: ${warning}`);
      }
      uses.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
      for (const use of uses) {
        options.onLog?.(
          `warning: ${use.file}:${use.line}  deprecated-api  ${formatDeprecationMessage(use)}`,
        );
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    options.onLog?.(`warning: deprecation check skipped: ${message}`);
  }

  return result;
}
