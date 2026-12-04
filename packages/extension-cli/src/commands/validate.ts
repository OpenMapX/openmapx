import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseContributors } from "@openmapx/extension-contracts/contributors";
import type { GrantId } from "@openmapx/extension-contracts/grants";
import {
  packageIntegration,
  validateIntegrationDirectory,
} from "@openmapx/integration-framework/installer";

import {
  validateExtensionAuthoringInput,
  validateServiceAuthoringInput,
} from "../extension-validation.js";

export type AuthoringKind = "integration" | "service" | "extension" | "contributors";
export interface AuthoringValidationResult {
  valid: boolean;
  errors: string[];
  warnings?: string[];
  /** For a service: what an administrator approves when installing it. */
  grants?: GrantId[];
}
export async function validateAuthoringInput(
  source: string,
  kind: AuthoringKind = "integration",
): Promise<AuthoringValidationResult> {
  try {
    if (kind === "integration") {
      const result = validateIntegrationDirectory(source);
      if (!result.valid) return result;
      // Apply the packager's exact community policy and asset checks without creating an archive.
      await packageIntegration({
        rootDir: process.cwd(),
        source: resolve(source),
        outFile: "",
        dryRun: true,
      });
      const manifest = JSON.parse(readFileSync(resolve(source, "manifest.json"), "utf8")) as {
        license?: string;
      };
      const hasLicense = readdirSync(source, { withFileTypes: true }).some(
        (entry) => entry.isFile() && /^(?:licen[cs]e|copying)(?:\.(?:md|txt))?$/i.test(entry.name),
      );
      const warnings =
        manifest.license && !hasLicense
          ? [
              `Manifest declares code licence ${manifest.license}, but no LICENSE, LICENCE or COPYING file exists. Add the full licence text and copyright holder before distributing.`,
            ]
          : [];
      return { valid: true, errors: [], ...(warnings.length ? { warnings } : {}) };
    }
    const raw: unknown = JSON.parse(readFileSync(source, "utf8"));
    if (kind === "service") return validateServiceAuthoringInput(raw);
    if (kind === "extension") return validateExtensionAuthoringInput(raw);
    if (kind === "contributors")
      return parseContributors(raw) !== undefined
        ? { valid: true, errors: [] }
        : {
            valid: false,
            errors: [
              "Expected an array of canonical contributor receipts; use [] only for explicitly empty provenance.",
            ],
          };
    return { valid: false, errors: [`Unsupported validation kind: ${kind}`] };
  } catch (error) {
    return { valid: false, errors: [(error as Error).message] };
  }
}
export async function runValidate(
  source: string,
  kind: AuthoringKind = "integration",
): Promise<void> {
  const result = await validateAuthoringInput(source, kind);
  for (const warning of result.warnings ?? []) console.warn(`WARNING: ${warning}`);
  if (result.valid) {
    console.log(
      `✓ ${source}: valid ${kind} authoring input (host installation applies additional runtime checks)`,
    );
    if (result.grants) {
      console.log(
        `Grants an admin must approve: ${result.grants.length ? result.grants.join(", ") : "none"}`,
      );
    }
  } else {
    console.error(`✗ ${source}: invalid ${kind}`);
    for (const error of result.errors) console.error(`  - ${error}`);
    process.exitCode = 1;
  }
}
