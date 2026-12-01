import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setVerifiedIntegrationFiles } from "../integration-files";
import {
  contentTypeFor,
  describedFileSha256,
  describeIntegrationFiles,
  isServablePath,
  servedFileIsInside,
} from "../integration-web-files";

let dir: string;

function write(path: string, contents: string): void {
  const target = join(dir, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openmapx-web-files-"));
});

afterEach(() => {
  setVerifiedIntegrationFiles([], new Map());
  rmSync(dir, { recursive: true, force: true });
});

describe("describeIntegrationFiles", () => {
  it("describes the servable set and its digest", () => {
    write("dist/web/index.mjs", "export default {}");
    write("assets/a.svg", "<svg/>");
    write("messages/en.json", "{}");
    write("index.ts", "secret");
    const files = describeIntegrationFiles(dir, { frontend: { entry: "dist/web/index.mjs" } });
    expect(files).toEqual({
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      webEntry: "dist/web/index.mjs",
      messageLocales: ["en"],
    });
    write("assets/a.svg", "<svg></svg>");
    expect(
      describeIntegrationFiles(dir, { frontend: { entry: "dist/web/index.mjs" } })?.digest,
    ).not.toBe(files?.digest);
  });

  it("describes messages without an entry for an integration that ships no web code", () => {
    write("messages/de.json", "{}");
    expect(describeIntegrationFiles(dir, {})).toEqual({
      digest: expect.any(String),
      messageLocales: ["de"],
    });
  });

  it("returns undefined for a directory with no servable file", () => {
    write("index.ts", "x");
    expect(describeIntegrationFiles(dir, {})).toBeUndefined();
  });

  it("leaves webEntry out when the declared entry is not in the set", () => {
    write("messages/en.json", "{}");
    expect(
      describeIntegrationFiles(dir, { frontend: { entry: "dist/web/index.mjs" } }),
    ).not.toHaveProperty("webEntry");
  });

  it("takes a verified directory's set from the recorded digests without reading files", () => {
    const recorded = [
      { path: "messages/en.json", sha256: sha256("{}") },
      { path: "assets/a.svg", sha256: sha256("<svg/>") },
      { path: "index.ts", sha256: sha256("secret") },
    ];
    setVerifiedIntegrationFiles([dirname(dir)], new Map([[dir, recorded]]));
    const files = describeIntegrationFiles(dir, {});
    const expected = createHash("sha256")
      .update(`assets/a.svg\0${sha256("<svg/>")}\nmessages/en.json\0${sha256("{}")}\n`)
      .digest("hex");
    expect(files).toEqual({ digest: expected, messageLocales: ["en"] });
  });

  it("gives the same digest to the hashed and the recorded set", () => {
    write("assets/a.svg", "<svg/>");
    write("messages/en.json", "{}");
    const hashed = describeIntegrationFiles(dir, {});
    setVerifiedIntegrationFiles(
      [dirname(dir)],
      new Map([
        [
          dir,
          [
            { path: "assets/a.svg", sha256: sha256("<svg/>") },
            { path: "messages/en.json", sha256: sha256("{}") },
          ],
        ],
      ]),
    );
    expect(describeIntegrationFiles(dir, {})?.digest).toBe(hashed?.digest);
  });

  it("records the SHA-256 of each described path and nothing else", () => {
    write("assets/a.svg", "<svg/>");
    write("index.ts", "secret");
    const files = describeIntegrationFiles(dir, {});
    if (!files) throw new Error("expected a description");
    expect(describedFileSha256(files, "assets/a.svg")).toBe(sha256("<svg/>"));
    expect(describedFileSha256(files, "index.ts")).toBeUndefined();
    expect(describedFileSha256(files, "assets/b.svg")).toBeUndefined();
  });

  it("follows a link only while its target stays inside the directory", () => {
    const outside = mkdtempSync(join(tmpdir(), "openmapx-web-files-outside-"));
    try {
      writeFileSync(join(outside, "index.mjs"), "export default {}");
      write("build/index.mjs", "export default { inside: true }");
      write("assets/a.svg", "<svg/>");
      mkdirSync(join(dir, "dist"));
      symlinkSync(outside, join(dir, "dist/web"), "dir");
      symlinkSync(join(dir, "build"), join(dir, "assets/build"), "dir");
      symlinkSync(join(dir, "assets"), join(dir, "assets/loop"), "dir");
      const files = describeIntegrationFiles(dir, {});
      if (!files) throw new Error("expected a description");
      expect(describedFileSha256(files, "dist/web/index.mjs")).toBeUndefined();
      expect(describedFileSha256(files, "assets/build/index.mjs")).toBe(
        sha256("export default { inside: true }"),
      );
      expect(servedFileIsInside(dir, "assets/build/index.mjs")).toBe(true);
      expect(servedFileIsInside(dir, "dist/web/index.mjs")).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("isServablePath", () => {
  it("refuses paths outside the servable set", () => {
    for (const p of [
      "index.ts",
      "manifest.json",
      "dist/backend/index.mjs",
      "assets/../index.ts",
      "/assets/a.svg",
      "assets//a.svg",
      "assets\\a.svg",
      "strings/en.json",
    ])
      expect(isServablePath(p), p).toBe(false);
    expect(isServablePath("assets/img/a.png")).toBe(true);
  });

  it("refuses dot segments, a bare prefix and paths longer than 512 characters", () => {
    for (const p of ["assets/./a.svg", "assets/", "messages", `assets/${"a".repeat(506)}`])
      expect(isServablePath(p), p).toBe(false);
    expect(isServablePath(`assets/${"a".repeat(505)}`)).toBe(true);
  });
});

describe("contentTypeFor", () => {
  it("never serves HTML or WebAssembly as a document or module", () => {
    expect(contentTypeFor("assets/page.html")).toBe("application/octet-stream");
    expect(contentTypeFor("assets/mod.wasm")).toBe("application/octet-stream");
    expect(contentTypeFor("dist/web/index.mjs")).toBe("text/javascript; charset=utf-8");
  });

  it("names the types of the shipped formats", () => {
    expect(contentTypeFor("messages/en.json")).toBe("application/json; charset=utf-8");
    expect(contentTypeFor("assets/a.geojson")).toBe("application/json; charset=utf-8");
    expect(contentTypeFor("assets/a.css")).toBe("text/css; charset=utf-8");
    expect(contentTypeFor("assets/a.svg")).toBe("image/svg+xml; charset=utf-8");
    expect(contentTypeFor("assets/a.JPG")).toBe("image/jpeg");
    expect(contentTypeFor("assets/a.woff2")).toBe("font/woff2");
    expect(contentTypeFor("assets/a.glb")).toBe("model/gltf-binary");
    expect(contentTypeFor("assets/a.pbf")).toBe("application/x-protobuf");
  });
});
