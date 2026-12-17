import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { packageIntegration } from "@openmapx/integration-framework/installer";
import { afterEach } from "vitest";
import { IntegrationStore } from "../../src/lib/integration-store";

export const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const uid = process.geteuid?.() ?? 0;
export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export function manifest(id: string, region = "eu"): Record<string, unknown> {
  return {
    id,
    name: id,
    version: "1.0.0",
    domains: ["map-overlay"],
    quality: "community",
    platform: "1.0",
    configSchema: { type: "object", properties: { region: { enum: [region] } } },
  };
}

export interface Fixture {
  root: string;
  store: IntegrationStore;
  /** Archives the fake download serves, by URL. */
  artifacts: Map<string, string>;
  downloads: string[];
}

export function fixture(options: { downloadError?: Error } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "openmapx-integration-store-"));
  roots.push(root);
  mkdirSync(join(root, "infra", "docker", "state", "ops-agent"), {
    recursive: true,
    mode: 0o700,
  });
  const artifacts = new Map<string, string>();
  const downloads: string[] = [];
  const store = new IntegrationStore({
    rootDir: root,
    uid,
    builtInIds: () => new Set(["example-routing"]),
    download: async ({ url, destination }) => {
      downloads.push(url.href);
      if (options.downloadError) throw options.downloadError;
      const path = artifacts.get(url.href);
      if (!path) throw new Error("unreachable");
      copyFileSync(path, destination);
    },
  });
  return { root, store, artifacts, downloads };
}

/** An artifact as `openmapx-ext package` builds it, served at a URL. */
export async function artifact(
  f: Fixture,
  id: string,
  options: {
    region?: string;
    strings?: Record<string, string>;
    description?: string;
    password?: boolean;
  } = {},
) {
  const source = mkdtempSync(join(tmpdir(), "openmapx-integration-source-"));
  roots.push(source);
  writeFileSync(
    join(source, "manifest.json"),
    JSON.stringify({
      ...manifest(id, options.region),
      ...(options.password
        ? {
            configSchema: {
              type: "object",
              properties: {
                region: { enum: ["eu"] },
                password: { type: "string", "x-openmapx-secret": true },
              },
            },
          }
        : {}),
      ...(options.description ? { description: options.description } : {}),
    }),
  );
  if (options.strings) {
    mkdirSync(join(source, "strings"));
    for (const [locale, text] of Object.entries(options.strings)) {
      writeFileSync(join(source, "strings", `${locale}.json`), text);
    }
  }
  const outFile = join(source, "..", `${id}-${options.region ?? "eu"}-${Math.random()}.tar.gz`);
  roots.push(outFile);
  await packageIntegration({ rootDir: f.root, source, outFile });
  const url = `https://artifacts.example.test/${id}/${sha256(readFileSync(outFile)).slice(0, 8)}.tar.gz`;
  f.artifacts.set(url, outFile);
  // The pin as an operation carries it; the archive's path stays out of it.
  const pin = { kind: "artifact" as const, url, sha256: sha256(readFileSync(outFile)) };
  return Object.defineProperty(pin, "path", { value: outFile, enumerable: false }) as typeof pin & {
    path: string;
  };
}

export function record(f: Fixture, id: string) {
  return services.readIntegrationRecords(join(f.root, "infra", "docker"), uid).records.get(id);
}

export const loads = (f: Fixture) => [...services.loadTrustedIntegrationSchemas(f.root).keys()];
