import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setVerifiedIntegrationFiles } from "../integration-files";
import {
  contentTypeFor,
  describedFile,
  describeIntegrationFiles,
  isServablePath,
  retainDescribedFileSets,
  servedPathHasNoLink,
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

  it("records nothing below dist/web but the entry, and no stray file below messages", () => {
    write("dist/web/index.mjs", "export default {}");
    write("messages/en.json", "{}");
    const manifest = { frontend: { entry: "dist/web/index.mjs" } };
    const plain = describeIntegrationFiles(dir, manifest);
    if (!plain) throw new Error("expected a description");
    write("dist/web/chunk.mjs", "export {}");
    write("dist/web/index.mjs.map", "{}");
    write("dist/web/other/index.mjs", "export {}");
    write("messages/.DS_Store", "x");
    write("messages/README.md", "x");
    const files = describeIntegrationFiles(dir, manifest);
    expect(files).toEqual(plain);
    for (const path of [
      "dist/web/chunk.mjs",
      "dist/web/index.mjs.map",
      "dist/web/other/index.mjs",
      "messages/.DS_Store",
      "messages/README.md",
    ])
      expect.soft(describedFile(dir, plain.digest, path), path).toBeUndefined();
    const recorded = ["dist/web/index.mjs", "dist/web/chunk.mjs", "messages/.DS_Store"].map(
      (path) => ({ path, sha256: sha256(path) }),
    );
    setVerifiedIntegrationFiles([dirname(dir)], new Map([[dir, recorded]]));
    const verified = describeIntegrationFiles(dir, manifest);
    if (!verified) throw new Error("expected a description");
    expect(describedFile(dir, verified.digest, "dist/web/index.mjs")).toBeDefined();
    expect(describedFile(dir, verified.digest, "dist/web/chunk.mjs")).toBeUndefined();
    expect(describedFile(dir, verified.digest, "messages/.DS_Store")).toBeUndefined();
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
    expect(describedFile(dir, files.digest, "assets/a.svg")).toEqual({
      path: "assets/a.svg",
      sha256: sha256("<svg/>"),
    });
    expect(describedFile(dir, files.digest, "index.ts")).toBeUndefined();
    expect(describedFile(dir, files.digest, "assets/b.svg")).toBeUndefined();
  });

  it("finds the recorded set for a copy of the description", () => {
    write("assets/a.svg", "<svg/>");
    const files = describeIntegrationFiles(dir, {});
    if (!files) throw new Error("expected a description");
    const copy = structuredClone(files);
    expect(describedFile(dir, copy.digest, "assets/a.svg")?.sha256).toBe(sha256("<svg/>"));
    expect(describedFile(dir, "0".repeat(64), "assets/a.svg")).toBeUndefined();
  });

  it("never follows a symbolic link, wherever its target lies", () => {
    const outside = mkdtempSync(join(tmpdir(), "openmapx-web-files-outside-"));
    try {
      writeFileSync(join(outside, "index.mjs"), "export default {}");
      write("integration.json", '{"id":"demo"}');
      write("dist/backend/index.mjs", "backend");
      write("build/index.mjs", "export default { inside: true }");
      write("assets/a.svg", "<svg/>");
      write("other/en.json", "{}");
      mkdirSync(join(dir, "dist/web"), { recursive: true });
      symlinkSync(outside, join(dir, "dist/web/outside"), "dir");
      symlinkSync(join(dir, "build"), join(dir, "assets/build"), "dir");
      symlinkSync(join(dir, "assets"), join(dir, "assets/loop"), "dir");
      symlinkSync("../integration.json", join(dir, "assets/x"), "file");
      symlinkSync("../dist/backend", join(dir, "assets/backend"), "dir");
      symlinkSync("other", join(dir, "messages"), "dir");
      const files = describeIntegrationFiles(dir, {});
      if (!files) throw new Error("expected a description");
      expect(files.messageLocales).toEqual([]);
      for (const path of [
        "dist/web/outside/index.mjs",
        "assets/build/index.mjs",
        "assets/loop/a.svg",
        "assets/x",
        "assets/backend/index.mjs",
        "messages/en.json",
      ]) {
        expect.soft(describedFile(dir, files.digest, path), path).toBeUndefined();
        expect.soft(servedPathHasNoLink(dir, path), path).toBe(false);
      }
      expect(describedFile(dir, files.digest, "assets/a.svg")?.sha256).toBe(sha256("<svg/>"));
      expect(servedPathHasNoLink(dir, "assets/a.svg")).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("leaves out every file below a linked directory above a servable prefix", () => {
    const elsewhere = `${dir}-elsewhere`;
    mkdirSync(elsewhere);
    try {
      writeFileSync(join(elsewhere, "a.svg"), "<svg/>");
      write("build/web/index.mjs", "export default {}");
      write("messages/en.json", "{}");
      symlinkSync("build", join(dir, "dist"), "dir");
      symlinkSync(`../${basename(elsewhere)}`, join(dir, "assets"), "dir");
      const files = describeIntegrationFiles(dir, { frontend: { entry: "dist/web/index.mjs" } });
      if (!files) throw new Error("expected a description");
      expect(files).not.toHaveProperty("webEntry");
      expect(files.messageLocales).toEqual(["en"]);
      expect(describedFile(dir, files.digest, "dist/web/index.mjs")).toBeUndefined();
      expect(describedFile(dir, files.digest, "assets/a.svg")).toBeUndefined();
      expect(describedFile(dir, files.digest, "messages/en.json")?.sha256).toBe(sha256("{}"));
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("forgets the recorded sets of directories and digests no longer loaded", () => {
    write("assets/a.svg", "<svg/>");
    const old = describeIntegrationFiles(dir, {});
    write("assets/a.svg", "<svg></svg>");
    const current = describeIntegrationFiles(dir, {});
    if (!old || !current) throw new Error("expected descriptions");
    retainDescribedFileSets([{ directory: dir, files: current }]);
    expect(describedFile(dir, old.digest, "assets/a.svg")).toBeUndefined();
    expect(describedFile(dir, current.digest, "assets/a.svg")?.sha256).toBe(sha256("<svg></svg>"));
    retainDescribedFileSets([{ directory: dir }]);
    expect(describedFile(dir, current.digest, "assets/a.svg")).toBeUndefined();
  });

  it("refuses a directory or a missing path as a served file", () => {
    write("assets/img/a.png", "png");
    expect(servedPathHasNoLink(dir, "assets/img")).toBe(false);
    expect(servedPathHasNoLink(dir, "assets/img/b.png")).toBe(false);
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
      "dist/web/chunk.mjs",
      "dist/web/index.mjs.map",
      "dist/web/other/index.mjs",
      "messages/.DS_Store",
      "messages/en/extra.json",
      "assets/.DS_Store",
      "assets/.gitkeep",
      "assets/img/.hidden.svg",
      "assets/My File.svg",
      `assets/${"a".repeat(101)}`,
      `assets/${"d/".repeat(8)}deep.svg`,
    ])
      expect(isServablePath(p), p).toBe(false);
    expect(isServablePath("assets/img/a.png")).toBe(true);
    expect(isServablePath("assets/README.md")).toBe(true);
    expect(isServablePath(`assets/${"d/".repeat(7)}deep.svg`)).toBe(true);
    expect(isServablePath("dist/web/index.mjs")).toBe(true);
    expect(isServablePath("messages/pt-br.json")).toBe(true);
  });

  it("refuses dot segments, a bare prefix and paths longer than 512 characters", () => {
    const segments = (last: number) =>
      [...Array.from({ length: 4 }, () => "a".repeat(100)), "b".repeat(50), "c".repeat(last)].join(
        "/",
      );
    for (const p of ["assets/./a.svg", "assets/", "messages", `assets/${segments(51)}`])
      expect(isServablePath(p), p).toBe(false);
    expect(isServablePath(`assets/${segments(50)}`)).toBe(true);
  });

  it("neither digests nor records a file below assets that the archive layout refuses", () => {
    write("assets/a.svg", "<svg/>");
    const plain = describeIntegrationFiles(dir, {});
    if (!plain) throw new Error("expected a description");
    const refused = ["assets/.DS_Store", "assets/.gitkeep", "assets/My File.svg"];
    for (const path of refused) write(path, "x");
    const files = describeIntegrationFiles(dir, {});
    expect(files).toEqual(plain);
    for (const path of refused)
      expect.soft(describedFile(dir, plain.digest, path), path).toBeUndefined();
    setVerifiedIntegrationFiles(
      [dirname(dir)],
      new Map([
        [
          dir,
          ["assets/a.svg", ...refused].map((path) => ({
            path,
            sha256: path === "assets/a.svg" ? sha256("<svg/>") : sha256("x"),
          })),
        ],
      ]),
    );
    expect(describeIntegrationFiles(dir, {})?.digest).toBe(plain.digest);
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
