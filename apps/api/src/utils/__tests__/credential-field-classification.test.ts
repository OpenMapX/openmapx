// @vitest-environment node
// Repo-wide static guardrail: every credential-like configSchema field must be
// marked `x-openmapx-secret: true`. Such fields are vault-backed and render only
// on the admin **Credentials** tab; everything else renders on **Config**. A
// credential field missing the marker leaks into the Config form (plaintext) and
// never appears under Credentials — the exact bug this test prevents.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  manifestPaths,
  repositoryRoot,
} from "../../../../../scripts/fixtures/shipped-manifests.js";

interface FieldDef {
  format?: string;
  "x-openmapx-secret"?: unknown;
  "x-openmapx-setup"?: unknown;
}

/**
 * A field is "credential-like" when it is a masked input (`format: "password"`)
 * or carries an `x-openmapx-setup` guide (the "how to obtain this API key" block
 * is only attached to credentials). Both are unambiguous credential signals.
 */
function isCredentialLike(def: FieldDef): boolean {
  return def.format === "password" || def["x-openmapx-setup"] !== undefined;
}

function findViolations(): string[] {
  const violations: string[] = [];
  for (const p of manifestPaths()) {
    let m: { configSchema?: { properties?: Record<string, FieldDef> } };
    try {
      m = JSON.parse(readFileSync(p, "utf-8"));
    } catch {
      continue;
    }
    const props = m.configSchema?.properties ?? {};
    for (const [key, def] of Object.entries(props)) {
      if (!def || typeof def !== "object") continue;
      if (isCredentialLike(def) && def["x-openmapx-secret"] !== true) {
        violations.push(`${p} :: field "${key}" is credential-like but not x-openmapx-secret:true`);
      }
    }
  }
  return violations;
}

describe("configSchema credential classification", () => {
  it("marks every credential-like field x-openmapx-secret:true (so it lives only on Credentials, not Config)", () => {
    const violations = findViolations();
    expect(violations, `\n${violations.join("\n")}\n`).toEqual([]);
  });

  it("actually scans manifests (guards against a broken path)", () => {
    const paths = manifestPaths();
    expect(paths.length).toBeGreaterThan(20);
    expect(paths).toContain(join(repositoryRoot, "services", "postgis", "service.json"));
    expect(paths).toContain(
      join(repositoryRoot, "integrations", "live-transit-db-ris", "manifest.json"),
    );
  });
});
