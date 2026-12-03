import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildReport,
  checkReports,
  checkVersionTie,
  compareReports,
  parseDeprecation,
  REPORTED_PACKAGES,
  serializeReport,
  writeReports,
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

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing fixture value");
  return value;
}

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
    expect(ctx?.members?.schedule?.signature).toBe(
      "(name: string, options: { everyMs: number; }) => void",
    );
  });
  it("gives a bound value export the deprecation of its contract member", () => {
    expect(report().entries["."]?.cron?.deprecated).toBeUndefined();
    expect(buildReport({ ...options, contract: "Ctx" }).entries["."]?.cron?.deprecated).toEqual(
      DEP,
    );
  });
  it("serializes with sorted keys and a trailing newline, identically twice", () => {
    expect(serializeReport({ z: { b: 2, a: 1, c: 3 }, A: 0, m: 4 } as never)).toBe(
      '{\n  "A": 0,\n  "m": 4,\n  "z": {\n    "a": 1,\n    "b": 2,\n    "c": 3\n  }\n}\n',
    );
    expect(serializeReport(report())).toBe(serializeReport(report()));
    expect(serializeReport(report()).endsWith("}\n")).toBe(true);
  });
  it("holds no path of the machine that generated it", () => {
    expect(serializeReport(report())).not.toContain(root);
    expect(serializeReport(report())).not.toContain("import(");
  });
  it("closes referenced workspace types transitively and records callable and readonly members", () => {
    const built = report();
    expect(built.referenced?.Hidden?.members?.leaf?.signature).toBe("Leaf");
    expect(built.referenced?.Leaf?.members?.value?.signature).toBe("readonly string");
    expect(built.referenced?.Ctx).toBeUndefined();
    const shapes = built.entries["./shapes"];
    expect(shapes?.Callable?.members).toEqual({
      "()": { signature: "(value: Hidden): Leaf" },
      "new ()": { signature: "(value: Hidden): Leaf" },
      "[string]": { signature: "readonly unknown" },
      id: { signature: "readonly string" },
    });
    expect(shapes?.Generic?.signature).toBe(
      '<T extends string = "x"> { value: T; hidden: Hidden; }',
    );
    expect(shapes?.Base?.signature).toBe("abstract protected new");
    expect(shapes?.Base?.members?.["protected run"]?.signature).toBe("abstract () => void");
    expect(shapes?.Child?.members?.own?.signature).toBe("readonly 1");
    expect(shapes?.Child?.members?.["static captureStackTrace"]).toBeUndefined();
    expect(shapes?.Color?.signature).toBe("const Red = 1");
    expect(shapes?.TypeOnlyChild?.kind).toBe("type");
  });
  it("retains long aliases without truncation and sorts union constituents", () => {
    const long = Array.from({ length: 60 }, (_, i) => `field${i}: string`).join("; ");
    const tempRoot = createTempPackage({
      "src/index.ts": `export type Long = { ${long} }; export type Order = "z" | "a";`,
    });
    try {
      const built = buildReport({ ...options, root: tempRoot });
      expect(built.entries["."]?.Long?.signature).toContain("field59: string;");
      expect(built.entries["."]?.Long?.signature).not.toContain("...");
      expect(built.entries["."]?.Order?.signature).toBe('"a" | "z"');
      expect(Object.keys(built.entries)).toEqual(["."]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
  it("sorts unions inside call signatures and generic aliases", () => {
    const tempRoot = createTempPackage({
      "src/index.ts":
        'export type Generic<T extends "z" | "a"> = { value: "y" | "b" }; export function run(x: "z" | "a"): "y" | "b" { return "y"; }',
    });
    try {
      const built = buildReport({ ...options, root: tempRoot });
      expect(built.entries["."]?.Generic?.signature).toBe(
        '<T extends "a" | "z"> { value: "b" | "y"; }',
      );
      expect(built.entries["."]?.run?.signature).toBe('(x: "a" | "z"): "b" | "y"');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("parseDeprecation", () => {
  it.each([
    ["since 1.3 (2026-12-01); removable from 2.1 and after 2027-06-01. x", /two minor/],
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
  const baseline = {
    schemaVersion: 1,
    package: "@fixture/frozen",
    governedBy: "webPlatform",
    version: "1.0",
    frozen: true,
    entries: {
      ".": {
        fn: { kind: "function", signature: "(x: string): void", deprecated: DEP },
        I: {
          kind: "interface",
          signature: "",
          members: {
            x: { signature: "string" },
            "optional?": { signature: "number", deprecated: DEP },
          },
        },
        C: { kind: "class", signature: "(): C", members: { run: { signature: "() => void" } } },
        E: { kind: "enum", signature: "A = 1, B = 2" },
      },
    },
    referenced: {
      Hidden: { kind: "interface", signature: "", members: { value: { signature: "string" } } },
    },
  } as ReturnType<typeof buildReport>;
  it.each([
    [
      "function parameter",
      (next: typeof baseline) => {
        required(required(next.entries["."]).fn).signature = "(x: number): void";
      },
    ],
    [
      "kind",
      (next: typeof baseline) => {
        required(required(next.entries["."]).fn).kind = "const";
      },
    ],
    [
      "member type",
      (next: typeof baseline) => {
        required(required(required(required(next.entries["."]).I).members).x).signature = "number";
      },
    ],
    [
      "optional to required",
      (next: typeof baseline) => {
        const members = required(required(required(next.entries["."]).I).members);
        members.optional = required(members["optional?"]);
        delete members["optional?"];
      },
    ],
    [
      "required to optional",
      (next: typeof baseline) => {
        const members = required(required(required(next.entries["."]).I).members);
        members["x?"] = required(members.x);
        delete members.x;
      },
    ],
    [
      "required addition",
      (next: typeof baseline) => {
        required(required(required(next.entries["."]).I).members).added = { signature: "string" };
      },
    ],
    [
      "class method",
      (next: typeof baseline) => {
        required(required(required(required(next.entries["."]).C).members).run).signature =
          "(x: string) => void";
      },
    ],
    [
      "enum value",
      (next: typeof baseline) => {
        required(required(next.entries["."]).E).signature = "A = 3, B = 2";
      },
    ],
    [
      "enum removal",
      (next: typeof baseline) => {
        required(required(next.entries["."]).E).signature = "A = 1";
      },
    ],
    [
      "referenced type",
      (next: typeof baseline) => {
        required(required(required(required(next.referenced).Hidden).members).value).signature =
          "number";
      },
    ],
  ])("requires a major for %s changes", (_name, mutate) => {
    const next = structuredClone(baseline);
    mutate(next);
    expect(compareReports({ base: baseline, head: next, today: "2027-07-01" })).toEqual([
      expect.stringMatching(/breaking.*WEB_PLATFORM_VERSION.*major/),
    ]);
    next.version = "2.0";
    expect(compareReports({ base: baseline, head: next, today: "2027-07-01" })).toEqual([]);
  });
  it.each(["export", "optional member"])("requires a minor for an added %s", (kind) => {
    const next = structuredClone(baseline);
    if (kind === "export") required(next.entries["."]).added = { kind: "const", signature: "1" };
    else
      required(required(required(next.entries["."]).I).members)["added?"] = { signature: "string" };
    expect(compareReports({ base: baseline, head: next, today: "2027-07-01" })).toEqual([
      expect.stringMatching(/WEB_PLATFORM_VERSION.*minor/),
    ]);
    next.version = "1.1";
    expect(compareReports({ base: baseline, head: next, today: "2027-07-01" })).toEqual([]);
  });
  it("refuses unfreezing even with a major increase", () => {
    expect(
      compareReports({
        base: baseline,
        head: { ...baseline, frozen: false, version: "2.0" },
        today: "2027-07-01",
      }),
    ).toEqual([expect.stringContaining("frozen cannot be set back to false")]);
  });
  it("requires prior deprecation even for a removal in a new major", () => {
    const next = structuredClone(baseline);
    delete required(next.entries["."]).I;
    next.version = "2.0";
    expect(compareReports({ base: baseline, head: next, today: "2027-07-01" })).toEqual([
      expect.stringContaining("without prior deprecation"),
    ]);
  });
  it("requires a major even after a deprecated export's removal window", () => {
    const next = structuredClone(baseline);
    delete required(next.entries["."]).fn;
    next.version = "1.2";
    expect(compareReports({ base: baseline, head: next, today: "2027-07-01" })).toHaveLength(1);
    next.version = "2.0";
    expect(compareReports({ base: baseline, head: next, today: "2027-07-01" })).toEqual([]);
  });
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
  it("ignores ambient library statics while retaining workspace inheritance", () => {
    const tempRoot = createTempPackage({
      "src/index.ts":
        "export class Base extends Error { static own = 1; } export class Child extends Base {}",
    });
    const ambient = join(tempRoot, "pkg/node_modules/@types/ambient");
    mkdirSync(ambient, { recursive: true });
    const file = join(ambient, "index.d.ts");
    writeFileSync(file, "interface ErrorConstructor { thirdPartyStatic(): void }");
    try {
      const before = buildReport({ ...options, root: tempRoot });
      expect(before.entries["."]?.Child?.members?.["static own"]?.signature).toBe("number");
      expect(before.entries["."]?.Child?.members?.["static thirdPartyStatic"]).toBeUndefined();
      writeFileSync(
        file,
        "interface ErrorConstructor { thirdPartyStatic(): void; newLibraryMember: string }",
      );
      expect(serializeReport(buildReport({ ...options, root: tempRoot }))).toBe(
        serializeReport(before),
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
  it("includes workspace declarations reached through package symlinks", () => {
    const tempRoot = createTempPackage({ "src/index.ts": 'export { run } from "local";' });
    mkdirSync(join(tempRoot, "local"));
    mkdirSync(join(tempRoot, "pkg/node_modules"));
    writeFileSync(
      join(tempRoot, "local/index.ts"),
      "interface Options { value: string }; export function run(options: Options): void {} ",
    );
    symlinkSync(join(tempRoot, "local"), join(tempRoot, "pkg/node_modules/local"), "dir");
    try {
      expect(
        buildReport({ ...options, root: tempRoot }).referenced?.Options?.members?.value?.signature,
      ).toBe("string");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
  it("keeps contract deprecation on the root and gives own tags precedence", () => {
    const own = { ...DEP, note: "Own note." };
    const tag = `since ${DEP.since} (${DEP.sinceDate}); removable from ${DEP.removableFrom} and after ${DEP.removableAfter}.`;
    const tempRoot = createTempPackage({
      "src/index.ts": `export interface Ctx {\n /** @deprecated ${tag} Use schedule instead. */\n cron(): void; }\n/** @deprecated ${tag} Own note. */\nexport function cron() {}`,
      "src/sub.ts": `export interface Ctx {\n /** @deprecated ${tag} Use schedule instead. */\n cron(): void; }\nexport function cron() {}`,
    });
    writeFileSync(
      join(tempRoot, "pkg/package.json"),
      JSON.stringify({
        name: "@fixture/temp",
        exports: { ".": "./src/index.ts", "./sub": "./src/sub.ts" },
      }),
    );
    try {
      const built = buildReport({ ...options, root: tempRoot, contract: "Ctx" });
      expect(built.entries["."]?.cron?.deprecated).toEqual(own);
      expect(built.entries["./sub"]?.Ctx?.members?.cron?.deprecated).toEqual(DEP);
      expect(built.entries["./sub"]?.cron?.deprecated).toBeUndefined();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("distinguishes colliding references and follows inherited and inferred workspace types", () => {
    const tempRoot = createTempPackage({
      "src/a.ts":
        "export interface Hidden { a: string }; export interface Parent { inherited: Hidden }; export class Base { own: Hidden; constructor(value: Hidden) { this.own = value; } }",
      "src/b.ts":
        "export interface Hidden { b: number }; export function inferred() { return {} as Hidden; }",
      "src/index.ts":
        'import { Base, type Parent } from "./a"; export { inferred } from "./b"; export interface Child extends Parent {} export class Derived extends Base {} export type Query = typeof import("./a");',
    });
    try {
      const built = buildReport({ ...options, root: tempRoot });
      expect(built.referenced?.["Hidden@pkg/src/a.ts"]?.members?.a?.signature).toBe("string");
      expect(built.referenced?.["Hidden@pkg/src/b.ts"]?.members?.b?.signature).toBe("number");
      expect(built.entries["."]?.Derived?.members?.own?.signature).toBe("Hidden");
      expect(built.referenced?.Base?.kind).toBe("class");
      expect(built.referenced?.Parent?.members?.inherited?.signature).toBe("Hidden");
      expect(built.referenced?.Error).toBeUndefined();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
  it("records workspace typeof queries and import queries without machine paths", () => {
    const tempRoot = createTempPackage({
      "src/local.ts": "export const value = 1; export interface Shape { x: string }",
      "src/index.ts":
        'const local = { value: 1 }; export type Local = typeof local; export type Module = typeof import("./local"); export type Imported = import("./local").Shape;',
    });
    try {
      const built = buildReport({ ...options, root: tempRoot });
      expect(built.referenced?.local?.signature).toBe("{ value: number; }");
      expect(built.referenced?.Shape?.members?.x?.signature).toBe("string");
      expect(serializeReport(built)).not.toContain(tempRoot);
      expect(
        Object.values(built.referenced ?? {}).some(
          (item) => item.kind === "namespace" && item.members?.value?.signature === "1",
        ),
      ).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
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
      expect(entry?.sub).toEqual({
        kind: "namespace",
        signature: "alpha, beta",
        members: {
          alpha: { kind: "const", signature: "1" },
          beta: { kind: "const", signature: "2" },
        },
      });
      expect(entry?.Dual?.kind).toBe("const");
      expect(entry?.Widget?.kind).toBe("class");
      expect(entry?.Widget?.signature).toBe("(label: string): Widget");
      expect(Object.keys(entry?.Widget?.members ?? {})).toEqual([
        "label",
        "protected internal",
        "static version",
      ]);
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

describe("checkReports", () => {
  const packages = [{ directory: "pkg", governedBy: "platform" }] as const;
  const versions = { platform: "1.0", webPlatform: "1.0" };
  it("checks drift, malformed deprecations, base compatibility and addition notices", () => {
    const tempRoot = createTempPackage({ "src/index.ts": "export const value = 1;" });
    const args = { root: tempRoot, packages, versions, today: "2027-07-01" };
    try {
      writeReports(args);
      expect(checkReports(args)).toEqual({ failures: [], notices: [] });
      const stored = JSON.parse(readFileSync(join(tempRoot, "pkg/api-report.json"), "utf8"));
      writeFileSync(join(tempRoot, "pkg/src/index.ts"), "export const value = 2;");
      const drift = checkReports(args);
      expect(drift.failures.join("\n")).toMatch(/out of date.*api-report:generate.*~value/);
      expect(drift.failures.join("\n")).toMatch(
        /Removed or changed \(-, ~\).*major.*PLATFORM_VERSION/,
      );
      expect(drift.failures.join("\n")).toMatch(/Added \(\+\).*minor/);
      writeFileSync(
        join(tempRoot, "pkg/src/index.ts"),
        "/** @deprecated invalid */\nexport const value = 1;",
      );
      expect(checkReports(args).failures).toEqual([
        expect.stringContaining("Deprecation tag does not match required form"),
      ]);
      writeFileSync(join(tempRoot, "pkg/src/index.ts"), "export const value = 1;");
      const base = { ...stored, frozen: true, entries: { ".": {} } };
      expect(checkReports({ ...args, base: () => base }).failures).toEqual([
        expect.stringContaining("frozen cannot be set back to false"),
      ]);
      const additiveBase = { ...stored, entries: { ".": {} } };
      expect(checkReports({ ...args, base: () => additiveBase }).notices).toEqual([
        expect.stringMatching(/1 entries or optional members added.*PLATFORM_VERSION.*minor/),
      ]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
  it("keeps frozen on write and counts added optional members", () => {
    const tempRoot = createTempPackage({ "src/index.ts": "export interface I { x: string }" });
    const args = { root: tempRoot, packages, versions, today: "2027-07-01" };
    try {
      const base = buildReport({ ...options, root: tempRoot, frozen: true });
      writeFileSync(join(tempRoot, "pkg/api-report.json"), serializeReport(base));
      writeFileSync(
        join(tempRoot, "pkg/src/index.ts"),
        "export interface I { x: string; added?: number } ",
      );
      writeReports(args);
      expect(JSON.parse(readFileSync(join(tempRoot, "pkg/api-report.json"), "utf8")).frozen).toBe(
        true,
      );
      const result = checkReports({ ...args, base: () => base });
      expect(result.failures).toEqual([expect.stringMatching(/PLATFORM_VERSION.*minor/)]);
      expect(result.notices).toEqual([
        expect.stringMatching(/1 entries or optional members added/),
      ]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
