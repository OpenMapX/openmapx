import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runBundle } from "../commands/bundle.js";
import { scaffoldExtension, scaffoldService } from "../commands/scaffold.js";
import { runValidate, validateAuthoringInput } from "../commands/validate.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "extension-author-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
/** Pins the image as an author does once it is published. */
function pinImage(source: string): string {
  const manifest = JSON.parse(readFileSync(source, "utf8"));
  manifest.container.digest = `sha256:${"a".repeat(64)}`;
  writeFileSync(source, JSON.stringify(manifest));
  return source;
}
const doc = {
  id: "demo",
  name: "Demo",
  version: "0.1.0",
  platform: "1.0",
  services: [{ repo: "https://github.com/example/demo", ref: "v0.1.0", service: "demo-service" }],
  config: [
    {
      key: "demoMode",
      targets: [{ component: "service:demo-service", key: "DEMO_MODE" }],
      default: "fixture",
    },
  ],
};

describe("complete authoring input", () => {
  it("reports the same reserved id for scaffolding, service and bundle validation", async () => {
    const id = "core";
    const error = 'Id "core" is reserved by OpenMapX';
    expect(() => scaffoldService({ id, outDir: dir })).toThrow(error);
    expect(() => scaffoldExtension({ shape: "overlay", id, outDir: dir })).toThrow(error);
    expect(existsSync(join(dir, id))).toBe(false);
    const source = scaffoldService({ id: "demo-service", outDir: dir });
    const manifest = JSON.parse(readFileSync(source, "utf8"));
    writeFileSync(source, JSON.stringify({ ...manifest, id }));
    expect((await validateAuthoringInput(source, "service")).errors).toEqual([error]);
    writeFileSync(source, JSON.stringify({ ...doc, id }));
    expect((await validateAuthoringInput(source, "extension")).errors).toEqual([error]);
    const out = join(dir, "extension.json");
    expect(() => runBundle({ input: source, out })).toThrow(error);
    const flags = { name: doc.name, version: doc.version, out };
    const repo = "https://github.com/example/demo";
    expect(() => runBundle({ ...flags, id, service: [`${repo},,demo-service`] })).toThrow(error);
    expect(() => runBundle({ ...flags, id: doc.id, service: [`${repo},,core`] })).toThrow(error);
    expect(existsSync(out)).toBe(false);
  });
  it("validates and emits config from a complete input document", () => {
    const input = join(dir, "source.json");
    const out = join(dir, "extension.json");
    writeFileSync(input, JSON.stringify(doc));
    runBundle({ input, out });
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(doc);
  });
  it("rejects a config target outside the bundle before creating an output file", () => {
    const input = join(dir, "source.json");
    const out = join(dir, "extension.json");
    writeFileSync(
      input,
      JSON.stringify({
        ...doc,
        config: [
          { ...doc.config[0], targets: [{ component: "service:missing", key: "DEMO_MODE" }] },
        ],
      }),
    );
    expect(() => runBundle({ input, out })).toThrow(/declared component/);
    expect(existsSync(out)).toBe(false);
  });
  it("rejects mixed complete-input and component flags", () => {
    const input = join(dir, "source.json");
    writeFileSync(input, JSON.stringify(doc));
    expect(() => runBundle({ input, out: join(dir, "out.json"), id: "override" })).toThrow(
      /combine/,
    );
  });
  it("refuses the scaffolded services until their image is pinned, as a host does", async () => {
    const service = scaffoldService({ id: "demo-service", outDir: dir });
    const engine = scaffoldExtension({ shape: "engine", id: "demo", outDir: dir });
    for (const source of [service, join(engine, "service/service.json")]) {
      const { id } = JSON.parse(readFileSync(source, "utf8"));
      const result = await validateAuthoringInput(source, "service");
      expect(result).toEqual({
        valid: false,
        errors: [
          `Service "${id}" must pin its container image by sha256 digest in container.digest`,
        ],
        grants: [],
      });
      pinImage(source);
      expect((await validateAuthoringInput(source, "service")).errors).toEqual([]);
    }
  });
  it("validates a pinned service scaffold as community, and lists host privileges as grants", async () => {
    const source = pinImage(scaffoldService({ id: "demo-service", outDir: dir }));
    expect(await validateAuthoringInput(source, "service")).toEqual({
      valid: true,
      errors: [],
      grants: [],
    });
    const manifest = JSON.parse(readFileSync(source, "utf8"));
    manifest.container.privileged = true;
    writeFileSync(source, JSON.stringify(manifest));
    expect(await validateAuthoringInput(source, "service")).toEqual({
      valid: true,
      errors: [],
      grants: ["privileged"],
    });
  });
  it("prints the grants an admin must approve when validating a service", async () => {
    const source = pinImage(scaffoldService({ id: "demo-service", outDir: dir }));
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(line);
    });
    const exitCode = process.exitCode;
    try {
      await runValidate(source, "service");
      expect(lines).toContain("Grants an admin must approve: none");
      const manifest = JSON.parse(readFileSync(source, "utf8"));
      manifest.container.privileged = true;
      writeFileSync(source, JSON.stringify(manifest));
      await runValidate(source, "service");
      expect(process.exitCode).toBe(exitCode);
      expect(lines).toContain("Grants an admin must approve: privileged");
    } finally {
      log.mockRestore();
      process.exitCode = exitCode;
    }
  });
  it("requires the service scaffold to keep its memory limit", async () => {
    const source = scaffoldService({ id: "demo-service", outDir: dir });
    const manifest = JSON.parse(readFileSync(source, "utf8"));
    expect(manifest.container.memory).toMatch(/^[1-9][0-9]*[kmg]$/);
    delete manifest.container.memory;
    writeFileSync(source, JSON.stringify(manifest));
    const result = await validateAuthoringInput(source, "service");
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toMatch(/community_memory_limit_required/);
  });
  it("rejects malformed JSON and malformed contributor receipts", async () => {
    const source = join(dir, "input.json");
    writeFileSync(source, "{");
    expect((await validateAuthoringInput(source, "extension")).valid).toBe(false);
    writeFileSync(source, JSON.stringify([{ sourceId: "demo", name: 3 }]));
    expect((await validateAuthoringInput(source, "contributors")).valid).toBe(false);
    writeFileSync(source, "[]");
    expect((await validateAuthoringInput(source, "contributors")).valid).toBe(true);
  });
});

describe("bundle protocol preflight", () => {
  for (const platform of ["0.9", "1.1", "2.0", "", "bogus"]) {
    for (const mode of ["flags", "input"] as const) {
      it(`rejects ${mode} protocol ${JSON.stringify(platform)} without overwriting a bundle`, () => {
        const out = join(dir, "extension.json");
        const original = JSON.stringify(doc);
        writeFileSync(out, original);
        const input = join(dir, "source.json");
        writeFileSync(input, JSON.stringify({ ...doc, platform }));
        const opts =
          mode === "input"
            ? { input, out }
            : {
                id: doc.id,
                name: doc.name,
                version: doc.version,
                platform,
                service: ["https://github.com/example/demo,v0.1.0,demo-service"],
                out,
              };
        expect(() => runBundle(opts)).toThrow(/protocol|major.minor/);
        expect(readFileSync(out, "utf8")).toBe(original);
        rmSync(out);
        expect(() => runBundle(opts)).toThrow(/protocol|major.minor/);
        expect(existsSync(out)).toBe(false);
      });
    }
  }
});

it("rejects an extension requiring a newer web protocol before bundling", async () => {
  const input = join(dir, "source.json");
  writeFileSync(input, JSON.stringify({ ...doc, webPlatform: "1.1" }));
  expect((await validateAuthoringInput(input, "extension")).errors.join()).toMatch(
    /web.*protocol/i,
  );
  expect(() => runBundle({ input, out: join(dir, "extension.json") })).toThrow(/web.*protocol/i);
});

it.each(["v2", undefined])(
  "rejects a second service ref %s for the same repository",
  async (ref) => {
    const input = join(dir, "source.json");
    const services = [...doc.services, { ...doc.services[0], service: "second-service", ref }];
    writeFileSync(input, JSON.stringify({ ...doc, services }));
    expect((await validateAuthoringInput(input, "extension")).errors.join()).toMatch(
      /conflicting refs/,
    );
    expect(() => runBundle({ input, out: join(dir, "extension.json") })).toThrow(
      /conflicting refs/,
    );
  },
);

it.each(["provider", "engine", "overlay"] as const)(
  "installs the unpublished SDK dependencies together in the %s instructions",
  (shape) => {
    const source = scaffoldExtension({ shape, id: "demo-example", domain: "weather", outDir: dir });
    const readme = readFileSync(join(source, "README.md"), "utf8");
    const install = readme
      .split("\n")
      .find(
        (line) => line.startsWith("npm install ") && line.includes("./tools/integration-sdk.tgz"),
      );
    expect(install?.split(" ")).toContain("./tools/extension-contracts.tgz");
  },
);
