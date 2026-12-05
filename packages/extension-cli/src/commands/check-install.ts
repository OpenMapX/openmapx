import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKEND_ENTRY_PATH } from "@openmapx/extension-contracts/archive";
import {
  assertBundleImports,
  integrationSdkSpecifiers,
} from "@openmapx/integration-framework/bundle-imports";
import {
  installIntegration,
  validateIntegrationDirectory,
} from "@openmapx/integration-framework/installer";
import sdkPackage from "@openmapx/integration-sdk/package.json";

const sdkSpecifiers = integrationSdkSpecifiers(sdkPackage.exports);

/** Run static host acceptance in a private temporary store, never importing the submitted bundle. */
export async function checkInstallArchive(
  archive: string,
  onLog: (line: string) => void = console.log,
  temporaryParent = tmpdir(),
): Promise<{ id: string }> {
  const rootDir = mkdtempSync(join(temporaryParent, "openmapx-ext-check-install-"));
  let step = "Archive installation";
  try {
    const installed = await installIntegration({
      rootDir,
      source: resolve(archive),
      sourceKind: "artifact",
      allowLocalSources: true,
    });
    onLog(`✓ ${step}`);
    step = "Installed directory validation";
    const result = validateIntegrationDirectory(installed.directory);
    if (!result.valid) throw new Error(result.errors.join("; "));
    onLog(`✓ ${step}`);
    step = "Backend bundle imports";
    const backend = join(installed.directory, BACKEND_ENTRY_PATH);
    if (existsSync(backend)) {
      const bytes = readFileSync(backend);
      assertBundleImports(bytes, createHash("sha256").update(bytes).digest("hex"), sdkSpecifiers);
      onLog(`✓ ${step}`);
    } else onLog(`- ${step}: no backend bundle`);
    return { id: installed.id };
  } catch (error) {
    throw new Error(`${step}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}
