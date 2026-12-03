import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildReport,
  checkVersionTie,
  compareReports,
  parseDeprecation,
  REPORTED_PACKAGES,
  serializeReport,
} from "./api-report.mjs";

const root = resolve(import.meta.dirname, "__fixtures__/api-report");
const options = {
  root,
  directory: "pkg",
  governedBy: "platform",
  version: "1.0",
  frozen: false,
} as const;
const report = () => buildReport(options);
const DEP = {
  since: "1.0",
  sinceDate: "2026-12-01",
  removableFrom: "1.2",
  removableAfter: "2027-06-01",
  note: "Use schedule instead.",
};

describe("buildReport", () => {
  it("lists every export of every entry with kind and signature", () => {
    const entry = report().entries["."];
    expect(Object.keys(entry ?? {})).toEqual(["Ctx", "LIMIT", "Mode", "cron", "make", "renamed"]);
    expect(entry?.LIMIT).toEqual({ kind: "const", signature: "5" });
    expect(entry?.Mode).toEqual({ kind: "type", signature: '"a" | "b"' });
    expect(entry?.make?.signature).toBe("(id: string): Ctx\n(id: string, strict: boolean): Ctx");
    expect(entry?.renamed).toEqual({ kind: "function", signature: "(n: number): number" });
  });
  it("records interface members and a member deprecation", () => {
    const ctx = report().entries["."]?.Ctx;
    expect(Object.keys(ctx?.members ?? {})).toEqual(["cron?", "id", "schedule"]);
    expect(ctx?.members?.["cron?"]?.deprecated).toEqual(DEP);
  });
  it("gives a bound value export the deprecation of its contract member", () => {
    expect(report().entries["."]?.cron?.deprecated).toBeUndefined();
    expect(buildReport({ ...options, contract: "Ctx" }).entries["."]?.cron?.deprecated).toEqual(
      DEP,
    );
  });
  it("serializes with sorted keys and a trailing newline, identically twice", () => {
    expect(serializeReport(report())).toBe(serializeReport(report()));
    expect(serializeReport(report()).endsWith("}\n")).toBe(true);
  });
  it("holds no path of the machine that generated it", () => {
    expect(serializeReport(report())).not.toContain(root);
    expect(serializeReport(report())).not.toContain("import(");
  });
});

describe("parseDeprecation", () => {
  it.each([
    ["since 1.0 (2026-12-01); removable from 1.1 and after 2027-06-01. x", /two minor/],
    ["since 1.0 (2026-12-01); removable from 1.2 and after 2027-05-31. x", /six months/],
    ["use something else", /form/],
  ])("rejects %s", (text, message) => {
    expect(parseDeprecation(text)).toEqual({ error: expect.stringMatching(message) });
  });
  it("accepts the next major as removal version", () => {
    expect(
      parseDeprecation("since 1.3 (2026-12-01); removable from 2.0 and after 2027-06-01. x"),
    ).toMatchObject({ removableFrom: "2.0" });
  });
});

describe("compareReports", () => {
  const head = (over: Partial<ReturnType<typeof buildReport>>) => ({
    ...report(),
    frozen: true,
    ...over,
  });
  const without = (name: string) => {
    const copy = structuredClone(report());
    delete copy.entries["."]?.[name];
    return copy;
  };
  it("accepts any change while the report is not frozen", () => {
    expect(
      compareReports({
        base: report(),
        head: { ...without("LIMIT"), frozen: false },
        today: "2027-01-01",
      }),
    ).toEqual([]);
  });
  it("refuses a removed export in the same major", () => {
    const failures = compareReports({
      base: head({}),
      head: { ...without("LIMIT"), frozen: true },
      today: "2027-01-01",
    });
    expect(failures).toEqual([expect.stringContaining("LIMIT")]);
  });
  it("refuses removing a member before its window has passed, in a new major too", () => {
    const next = structuredClone(head({ version: "2.0" }));
    delete next.entries["."]?.Ctx?.members?.["cron?"];
    expect(compareReports({ base: head({}), head: next, today: "2027-05-31" })).toHaveLength(1);
    expect(compareReports({ base: head({}), head: next, today: "2027-06-01" })).toEqual([]);
  });
});

describe("checkVersionTie", () => {
  const tie = (packageVersion: string, constant: string, frozen: boolean, pendingMinor = false) =>
    checkVersionTie({ packageVersion, constant, frozen, pendingMinor });
  it("ties only the major before the report is frozen", () => {
    expect(tie("1.0.0", "1.3", false)).toBeNull();
    expect(tie("0.1.0", "1.0", false)).toMatch(/0\.1\.0/);
  });
  it("ties the minor once frozen, allowing one behind while a minor change is pending", () => {
    expect(tie("1.1.2", "1.1", true)).toBeNull();
    expect(tie("1.0.4", "1.1", true)).toMatch(/1\.0\.4/);
    expect(tie("1.0.4", "1.1", true, true)).toBeNull();
    expect(tie("1.0.4", "1.2", true, true)).toMatch(/1\.0\.4/);
  });
});

function createTempPackage(files: Record<string, string>) {
  const tempRoot = mkdtempSync(join(tmpdir(), "openmapx-api-report-"));
  const pkgDir = join(tempRoot, "pkg");
  mkdirSync(join(pkgDir, "src"), { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({
      name: "@fixture/temp",
      version: "1.0.0",
      exports: {
        ".": { types: "./src/index.ts" },
        "./package.json": "./package.json",
      },
    }),
  );
  writeFileSync(
    join(pkgDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        module: "ESNext",
        moduleResolution: "Bundler",
        noEmit: true,
      },
      include: ["src"],
    }),
  );
  for (const [relPath, content] of Object.entries(files)) {
    writeFileSync(join(pkgDir, relPath), content);
  }
  return tempRoot;
}

describe("additional export kinds and machine independence", () => {
  it("lists both SDK packages in REPORTED_PACKAGES", () => {
    expect(REPORTED_PACKAGES).toEqual([
      { directory: "packages/integration-sdk", governedBy: "platform" },
      { directory: "packages/web-sdk", governedBy: "webPlatform", contract: "WebSdk" },
    ]);
  });

  it("extracts class, enum, namespace, dual value+type symbols, and rewrites typeof import paths", () => {
    const tempRoot = createTempPackage({
      "src/sub.ts": "export const alpha = 1;\nexport const beta = 2;\n",
      "src/index.ts": [
        'export * as sub from "./sub";',
        "export enum Color { Red = 0, Blue = 'blue' }",
        "export class Widget {",
        "  static version = 1;",
        "  private static hiddenStatic = 2;",
        "  public label: string;",
        "  private secret = 0;",
        "  protected internal = 0;",
        "  #priv = 0;",
        "  constructor(label: string) { this.label = label; void this.secret; void this.internal; void this.#priv; void Widget.hiddenStatic; }",
        "}",
        "export const Dual = { ok: true } as const;",
        "export type Dual = { ok: boolean };",
        'export type SubModule = typeof import("./sub");',
      ].join("\n"),
    });
    try {
      const built = buildReport({
        root: tempRoot,
        directory: "pkg",
        governedBy: "platform",
        version: "1.0",
        frozen: false,
      });
      const entry = built.entries["."];
      expect(entry?.Color).toEqual({ kind: "enum", signature: 'Red = 0, Blue = "blue"' });
      expect(entry?.sub).toEqual({ kind: "namespace", signature: "alpha, beta" });
      expect(entry?.Dual?.kind).toBe("const");
      expect(entry?.Widget?.kind).toBe("class");
      expect(entry?.Widget?.signature).toBe("(label: string): Widget");
      expect(Object.keys(entry?.Widget?.members ?? {})).toEqual(["label", "static version"]);
      expect(entry?.SubModule?.signature).toBe('typeof import("pkg/src/sub")');
      expect(serializeReport(built)).not.toContain(tempRoot);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("throws when a serialized signature still contains the machine root path", () => {
    const tempRoot = createTempPackage({});
    writeFileSync(
      join(tempRoot, "pkg/src/index.ts"),
      `export const LEAK = ${JSON.stringify(`${tempRoot}/secret`)} as const;\n`,
    );
    try {
      expect(() =>
        buildReport({
          root: tempRoot,
          directory: "pkg",
          governedBy: "platform",
          version: "1.0",
          frozen: false,
        }),
      ).toThrow("The API report of @fixture/temp contains a machine path at . LEAK.");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
