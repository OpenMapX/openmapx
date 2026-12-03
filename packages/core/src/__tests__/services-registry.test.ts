import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeRecordedRepository } from "../services/__tests__/__fixtures__/recorded-repository";
import { ServiceRegistry } from "../services/registry";

let tmp: string;

function writeManifest(slug: string, body: Record<string, unknown>) {
  const dir = join(tmp, "services", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "service.json"), JSON.stringify(body), "utf-8");
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-svc-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const baseManifest = {
  name: "Test",
  version: "1.0.0",
  platform: "1.0",
  quality: "built-in",
  container: { image: "test/image", tag: "latest", expose: [80], memory: "256m" },
};

function communityManifest(id: string): Record<string, unknown> {
  return {
    id,
    name: id,
    version: "1.0.0",
    platform: "1.0",
    quality: "community",
    container: {
      image: `registry.example.test/${id}`,
      tag: "1",
      digest: `sha256:${"a".repeat(64)}`,
      memory: "256m",
    },
  };
}

describe("ServiceRegistry.load", () => {
  it("discovers manifests under services/", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha", provides: ["routing-engine"] });
    writeManifest("beta", { ...baseManifest, id: "beta", provides: ["geocoder"] });

    const registry = new ServiceRegistry({ rootDir: tmp });
    await registry.load();

    expect(
      registry
        .list()
        .map((s) => s.manifest.id)
        .sort(),
    ).toEqual(["alpha", "beta"]);
    expect(registry.get("unknown")).toBeUndefined();
  });

  it("skips directories without service.json", async () => {
    mkdirSync(join(tmp, "services", "no-manifest"), { recursive: true });
    writeManifest("real", { ...baseManifest, id: "real" });

    const registry = new ServiceRegistry({ rootDir: tmp });
    await registry.load();

    expect(registry.list().map((s) => s.manifest.id)).toEqual(["real"]);
  });

  it("skips manifests that fail validation", async () => {
    writeManifest("good", { ...baseManifest, id: "good" });
    writeManifest("bad", { ...baseManifest, id: "BAD-UPPERCASE" });

    const registry = new ServiceRegistry({ rootDir: tmp });
    await registry.load();

    expect(registry.list().map((s) => s.manifest.id)).toEqual(["good"]);
  });

  it("marks community services the agent recorded in its community store", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    writeRecordedRepository(tmp, {
      extensionId: "extra-ext",
      services: [{ id: "extra", manifest: communityManifest("extra") }],
      approvedGrants: { extra: ["gpu"] },
    });

    const registry = new ServiceRegistry({ rootDir: tmp });
    await registry.load();

    expect(registry.get("alpha")?.isBuiltIn).toBe(true);
    expect(registry.get("extra")).toMatchObject({
      isBuiltIn: false,
      extension: { id: "extra-ext", approvedGrants: ["gpu"] },
    });
  });

  it("does not load a community checkout the agent holds no record of", async () => {
    const checkout = join(tmp, "infra", "docker", "state", "ops-agent", "community", "abc123");
    mkdirSync(join(checkout, "extra"), { recursive: true });
    writeFileSync(
      join(checkout, "extra", "service.json"),
      JSON.stringify(communityManifest("extra")),
    );

    const warnings: string[] = [];
    const registry = new ServiceRegistry({ rootDir: tmp, warnings });
    await registry.load();

    expect(registry.get("extra")).toBeUndefined();
    expect(warnings).toEqual([
      "Community repository abc123 has no record of the operations agent and is not loaded",
    ]);
  });

  it("reports, not silently drops, a community service that reuses a built-in ID", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    writeRecordedRepository(tmp, {
      extensionId: "alpha-ext",
      services: [{ id: "alpha", manifest: communityManifest("alpha") }],
    });
    const supplied = {
      manifest: { ...baseManifest, id: "alpha", quality: "community" as const },
      directory: "/community/alpha",
      isBuiltIn: false,
      enabled: true,
    };

    for (const options of [{}, { communityServices: [supplied] }]) {
      const warnings: string[] = [];
      const registry = new ServiceRegistry({ rootDir: tmp, warnings, ...options });
      await registry.load();

      expect(registry.list().map((service) => [service.manifest.id, service.isBuiltIn])).toEqual([
        ["alpha", true],
      ]);
      expect(warnings).toEqual([
        expect.stringMatching(
          /^Community service "alpha" at .+ is not loaded: its ID belongs to a built-in service$/,
        ),
      ]);
    }
  });

  it("sets aside, without loading, a recorded community manifest that claims the built-in quality tier", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    writeRecordedRepository(tmp, {
      extensionId: "spoof-ext",
      services: [
        {
          id: "spoof",
          manifest: {
            ...communityManifest("spoof"),
            quality: "built-in",
            bindMounts: [{ source: "@docker-socket", target: "/var/run/docker.sock" }],
          },
        },
      ],
    });

    const warnings: string[] = [];
    const registry = new ServiceRegistry({ rootDir: tmp, warnings });
    await registry.load();

    // The record's digest matches, so only this release's rules refuse it: the
    // repository is set aside, not loaded, and its id stays known.
    expect(registry.get("spoof")).toBeUndefined();
    expect(registry.get("alpha")?.isBuiltIn).toBe(true);
    expect([...registry.retiredServiceIds()]).toEqual(["spoof"]);
    expect(warnings).toEqual([]);
  });

  it("still reports a recorded community manifest whose bytes changed", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    const { repository, checkout } = writeRecordedRepository(tmp, {
      extensionId: "changed-ext",
      services: [{ id: "changed", manifest: communityManifest("changed") }],
    });
    writeFileSync(
      join(checkout, "changed", "service.json"),
      JSON.stringify({ ...communityManifest("changed"), quality: "built-in" }),
    );

    const warnings: string[] = [];
    const registry = new ServiceRegistry({ rootDir: tmp, warnings });
    await registry.load();

    expect(registry.get("changed")).toBeUndefined();
    expect(registry.retiredServiceIds().size).toBe(0);
    expect(warnings).toEqual([
      expect.stringContaining(
        `Community repository ${repository} no longer matches the service manifests`,
      ),
    ]);
  });

  it("does not load manifests from an in-flight dot-prefixed clone", async () => {
    const tmpCloneServiceDir = join(
      tmp,
      "infra",
      "docker",
      "state",
      "ops-agent",
      "community",
      ".tmp-clone-abc123",
      "svc",
    );
    mkdirSync(tmpCloneServiceDir, { recursive: true });
    writeFileSync(
      join(tmpCloneServiceDir, "service.json"),
      JSON.stringify({ ...baseManifest, id: "in-flight", quality: "community" }),
    );

    const warnings: string[] = [];
    const registry = new ServiceRegistry({ rootDir: tmp, warnings });
    await registry.load();

    expect(registry.get("in-flight")).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it("loads a recorded community manifest nested next to its service", async () => {
    writeRecordedRepository(tmp, {
      extensionId: "nested-ext",
      services: [
        { id: "nested-svc", manifest: communityManifest("nested-svc"), path: "services/ingest" },
      ],
    });

    const registry = new ServiceRegistry({ rootDir: tmp });
    await registry.load();

    expect(registry.get("nested-svc")?.isBuiltIn).toBe(false);
  });

  it("can apply an enabled id set after loading installed services", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    writeManifest("beta", { ...baseManifest, id: "beta" });

    const registry = new ServiceRegistry({ rootDir: tmp });
    await registry.load();
    registry.applyEnabledIds(new Set(["beta"]));

    expect(registry.list().map((s) => [s.manifest.id, s.enabled])).toEqual([
      ["alpha", false],
      ["beta", true],
    ]);
    expect(registry.enabled().map((s) => s.manifest.id)).toEqual(["beta"]);
  });
});
