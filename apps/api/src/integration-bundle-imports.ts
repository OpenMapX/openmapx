import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  assertBundleImports as assertSharedBundleImports,
  integrationSdkSpecifiers,
} from "@openmapx/integration-framework/bundle-imports";

let sdkSpecifiers: ReadonlySet<string> | undefined;

/** Scan against the SDK entries this host can actually load. */
export function assertBundleImports(bytes: Uint8Array, sha256: string): void {
  if (!sdkSpecifiers) {
    const require = createRequire(import.meta.url);
    const manifest = JSON.parse(
      readFileSync(require.resolve("@openmapx/integration-sdk/package.json"), "utf8"),
    ) as { exports?: Record<string, unknown> };
    sdkSpecifiers = integrationSdkSpecifiers(manifest.exports ?? {});
  }
  assertSharedBundleImports(bytes, sha256, sdkSpecifiers);
}
