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
    expect(built.referenced?.Leaf?.members?.value).toEqual({
      modifiers: ["readonly"],
      signature: "string",
    });
    expect(built.referenced?.Ctx).toBeUndefined();
    const shapes = built.entries["./shapes"];
    expect(shapes?.Callable?.members).toEqual({
      "()": { signature: "(value: Hidden): Leaf" },
      "new ()": { signature: "(value: Hidden): Leaf" },
      "[string]": { modifiers: ["readonly"], signature: "unknown" },
      id: { modifiers: ["readonly"], signature: "string" },
      list: { modifiers: ["readonly"], signature: "null | string[]" },
    });
    expect(shapes?.Generic?.signature).toBe(
      '<T extends string = "x"> { value: T; hidden: Hidden; }',
    );
    expect(shapes?.Base?.modifiers).toEqual(["abstract"]);
    expect(shapes?.Base?.signature).toBe("protected new");
    expect(shapes?.Base?.members?.["protected run"]).toEqual({
      modifiers: ["abstract"],
      signature: "() => void",
    });
    expect(shapes?.Child?.members?.own).toEqual({
      modifiers: ["readonly"],
      signature: "1",
    });
    expect(shapes?.Child?.members?.message).toBeUndefined();
    expect(shapes?.Child?.members?.name).toBeUndefined();
    expect(shapes?.Color?.signature).toBe("const Red = 1");
    expect(shapes?.TypeOnlyChild?.kind).toBe("type");
  });
  it("records readonly and abstract as modifiers separate from type text and union sorting", () => {
    const tempRoot = createTempPackage({
      "src/index.ts": [
        "export interface Shapes {",
        "  readonly prop: string[];",
        "  typeOnly: readonly string[];",
        "  readonly unionProp: string[] | null;",
        "  readonly [key: string]: string[] | null;",
        "}",
        "export interface ReadonlyIndexType {",
        "  [key: string]: readonly string[];",
        "}",
        "export abstract class AbstractHolder {",
        '  abstract value: "b" | "a";',
        "  get computed(): string { return ''; }",
        "  get mutable(): string { return ''; }",
        "  set mutable(_v: string) {}",
        "}",
      ].join("\n"),
    });
    try {
      const built = buildReport({ ...options, root: tempRoot });
      const shapesMembers = built.entries["."]?.Shapes?.members;
      expect(shapesMembers?.prop).toEqual({ modifiers: ["readonly"], signature: "string[]" });
      expect(shapesMembers?.typeOnly).toEqual({ signature: "readonly string[]" });
      expect(shapesMembers?.prop).not.toEqual(shapesMembers?.typeOnly);
      expect(shapesMembers?.unionProp).toEqual({
        modifiers: ["readonly"],
        signature: "null | string[]",
      });
      expect(shapesMembers?.["[string]"]).toEqual({
        modifiers: ["readonly"],
        signature: "null | string[]",
      });
      expect(built.entries["."]?.ReadonlyIndexType?.members?.["[string]"]).toEqual({
        signature: "readonly string[]",
      });
      const holder = built.entries["."]?.AbstractHolder;
      expect(holder?.modifiers).toEqual(["abstract"]);
      expect(holder?.members?.value).toEqual({ modifiers: ["abstract"], signature: '"a" | "b"' });
      expect(holder?.members?.computed).toEqual({ modifiers: ["readonly"], signature: "string" });
      expect(holder?.members?.mutable).toEqual({ signature: "string" });
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
  it("records @hostImplemented interfaces and uses stable symbol keys and mapped members", () => {
    const tempRoot = createTempPackage({
      "src/index.ts": [
        "/** @hostImplemented */",
        "export interface HostCtx { id: string; }",
        "/** @hostImplemented */",
        "interface HiddenHost { token: string; }",
        "export function getHost(): HiddenHost { return { token: '' }; }",
        "export interface AuthorIface { id: string; }",
        "export interface IterableShape { [Symbol.iterator](): Iterator<string>; }",
        'export interface MappedShape extends Record<"a" | "b", number> {}',
      ].join("\n"),
    });
    try {
      const built = buildReport({ ...options, root: tempRoot });
      expect(built.entries["."]?.HostCtx?.hostImplemented).toBe(true);
      expect(built.referenced?.HiddenHost?.hostImplemented).toBe(true);
      expect(built.entries["."]?.AuthorIface?.hostImplemented).toBeUndefined();
      expect(Object.keys(built.entries["."]?.IterableShape?.members ?? {})).toEqual([
        "[Symbol.iterator]",
      ]);
      expect(built.entries["."]?.MappedShape?.members).toEqual({
        a: { signature: "number" },
        b: { signature: "number" },
      });
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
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
  it("allows a minor backend protocol bump after the SDK freezes", () => {
    const base: ReturnType<typeof buildReport> = JSON.parse(
      readFileSync(
        resolve(import.meta.dirname, "../packages/integration-sdk/api-report.json"),
        "utf8",
      ),
    );
    base.frozen = true;
    const head = structuredClone(base);
    const [major, minor] = base.version.split(".");
    head.version = `${major}.${Number(minor) + 1}`;
    const version = required(head.entries["."]?.PLATFORM_VERSION);
    if (version.signature === JSON.stringify(base.version))
      version.signature = JSON.stringify(head.version);
    expect(compareReports({ base, head, today: "2027-07-01" })).toEqual([]);
  });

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
  it("treats added required members as minor on @hostImplemented interfaces and major otherwise", () => {
    const tempRoot = createTempPackage({
      "src/index.ts": [
        "/** @hostImplemented */",
        "export interface HostCtx { id: string; }",
        "export interface AuthorIface { id: string; }",
      ].join("\n"),
    });
    try {
      const base = buildReport({ ...options, root: tempRoot, frozen: true, version: "1.0" });
      writeFileSync(
        join(tempRoot, "pkg/src/index.ts"),
        [
          "/** @hostImplemented */",
          "export interface HostCtx { id: string; nextMethod(): void; }",
          "export interface AuthorIface { id: string; }",
        ].join("\n"),
      );
      const headSame = buildReport({ ...options, root: tempRoot, frozen: true, version: "1.0" });
      expect(compareReports({ base, head: headSame, today: "2027-07-01" })).toEqual([
        expect.stringMatching(/PLATFORM_VERSION.*minor/),
      ]);
      const headMinor = buildReport({ ...options, root: tempRoot, frozen: true, version: "1.1" });
      expect(compareReports({ base, head: headMinor, today: "2027-07-01" })).toEqual([]);
      // Adding @hostImplemented alongside a required member on a previously author-implemented interface stays breaking.
      writeFileSync(
        join(tempRoot, "pkg/src/index.ts"),
        [
          "/** @hostImplemented */",
          "export interface HostCtx { id: string; }",
          "/** @hostImplemented */",
          "export interface AuthorIface { id: string; extra: number; }",
        ].join("\n"),
      );
      const headSneaky = buildReport({ ...options, root: tempRoot, frozen: true, version: "1.1" });
      expect(compareReports({ base, head: headSneaky, today: "2027-07-01" })).toEqual([
        expect.stringMatching(/AuthorIface changed.*breaking.*major/),
        expect.stringMatching(/AuthorIface\.extra.*required member.*breaking.*major/),
      ]);
      // Adding @hostImplemented alone on a frozen interface counts as a changed entry (major).
      writeFileSync(
        join(tempRoot, "pkg/src/index.ts"),
        [
          "/** @hostImplemented */",
          "export interface HostCtx { id: string; }",
          "/** @hostImplemented */",
          "export interface AuthorIface { id: string; }",
        ].join("\n"),
      );
      const headTagAdded10 = buildReport({
        ...options,
        root: tempRoot,
        frozen: true,
        version: "1.0",
      });
      const headTagAdded11 = buildReport({
        ...options,
        root: tempRoot,
        frozen: true,
        version: "1.1",
      });
      const headTagAdded20 = buildReport({
        ...options,
        root: tempRoot,
        frozen: true,
        version: "2.0",
      });
      expect(compareReports({ base, head: headTagAdded10, today: "2027-07-01" })).toEqual([
        expect.stringMatching(/AuthorIface.*breaking.*PLATFORM_VERSION.*major/),
      ]);
      expect(compareReports({ base, head: headTagAdded11, today: "2027-07-01" })).toEqual([
        expect.stringMatching(/AuthorIface.*breaking.*PLATFORM_VERSION.*major/),
      ]);
      expect(compareReports({ base, head: headTagAdded20, today: "2027-07-01" })).toEqual([]);
      // Removing @hostImplemented alone on a frozen interface also counts as a changed entry (major).
      writeFileSync(
        join(tempRoot, "pkg/src/index.ts"),
        [
          "export interface HostCtx { id: string; }",
          "export interface AuthorIface { id: string; }",
        ].join("\n"),
      );
      const headTagRemoved11 = buildReport({
        ...options,
        root: tempRoot,
        frozen: true,
        version: "1.1",
      });
      const headTagRemoved20 = buildReport({
        ...options,
        root: tempRoot,
        frozen: true,
        version: "2.0",
      });
      expect(compareReports({ base, head: headTagRemoved11, today: "2027-07-01" })).toEqual([
        expect.stringMatching(/HostCtx.*breaking.*PLATFORM_VERSION.*major/),
      ]);
      expect(compareReports({ base, head: headTagRemoved20, today: "2027-07-01" })).toEqual([]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
  it("does not extend host-implemented leniency through an untagged intersecting type alias", () => {
    const tempRoot = createTempPackage({
      "src/index.ts": [
        "/** @hostImplemented */",
        "export interface Tagged { id: string; }",
        "export type Intersected = Tagged & { x: number };",
        "/** @hostImplemented */",
        "export interface Indirect { id: string; }",
        "export type DirectAlias = Indirect;",
        "export type IndirectIntersected = DirectAlias & { y: string };",
        "/** @hostImplemented */",
        "export interface PureHost { id: string; }",
        "export type PureFn = (ctx: PureHost) => void;",
      ].join("\n"),
    });
    try {
      const base = buildReport({ ...options, root: tempRoot, frozen: true, version: "1.0" });
      writeFileSync(
        join(tempRoot, "pkg/src/index.ts"),
        [
          "/** @hostImplemented */",
          "export interface Tagged { id: string; extra: boolean; }",
          "export type Intersected = Tagged & { x: number };",
          "/** @hostImplemented */",
          "export interface Indirect { id: string; }",
          "export type DirectAlias = Indirect;",
          "export type IndirectIntersected = DirectAlias & { y: string };",
          "/** @hostImplemented */",
          "export interface PureHost { id: string; }",
          "export type PureFn = (ctx: PureHost) => void;",
        ].join("\n"),
      );
      const headTagged11 = buildReport({
        ...options,
        root: tempRoot,
        frozen: true,
        version: "1.1",
      });
      const headTagged20 = buildReport({
        ...options,
        root: tempRoot,
        frozen: true,
        version: "2.0",
      });
      expect(compareReports({ base, head: headTagged11, today: "2027-07-01" })).toEqual([
        expect.stringMatching(/Tagged\.extra.*required member.*breaking.*major/),
      ]);
      expect(compareReports({ base, head: headTagged20, today: "2027-07-01" })).toEqual([]);

      writeFileSync(
        join(tempRoot, "pkg/src/index.ts"),
        [
          "/** @hostImplemented */",
          "export interface Tagged { id: string; }",
          "export type Intersected = Tagged & { x: number };",
          "/** @hostImplemented */",
          "export interface Indirect { id: string; extra: boolean; }",
          "export type DirectAlias = Indirect;",
          "export type IndirectIntersected = DirectAlias & { y: string };",
          "/** @hostImplemented */",
          "export interface PureHost { id: string; }",
          "export type PureFn = (ctx: PureHost) => void;",
        ].join("\n"),
      );
      const headIndirect11 = buildReport({
        ...options,
        root: tempRoot,
        frozen: true,
        version: "1.1",
      });
      expect(compareReports({ base, head: headIndirect11, today: "2027-07-01" })).toEqual([
        expect.stringMatching(/Indirect\.extra.*required member.*breaking.*major/),
      ]);

      writeFileSync(
        join(tempRoot, "pkg/src/index.ts"),
        [
          "/** @hostImplemented */",
          "export interface Tagged { id: string; }",
          "export type Intersected = Tagged & { x: number };",
          "/** @hostImplemented */",
          "export interface Indirect { id: string; }",
          "export type DirectAlias = Indirect;",
          "export type IndirectIntersected = DirectAlias & { y: string };",
          "/** @hostImplemented */",
          "export interface PureHost { id: string; extra: boolean; }",
          "export type PureFn = (ctx: PureHost) => void;",
        ].join("\n"),
      );
      const headPure11 = buildReport({ ...options, root: tempRoot, frozen: true, version: "1.1" });
      expect(compareReports({ base, head: headPure11, today: "2027-07-01" })).toEqual([]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
  it("requires a major when member modifiers change on a frozen report", () => {
    const next = structuredClone(baseline);
    required(required(required(next.entries["."]).I).members).x = {
      modifiers: ["readonly"],
      signature: "string",
    };
    expect(compareReports({ base: baseline, head: next, today: "2027-07-01" })).toEqual([
      expect.stringMatching(/breaking.*WEB_PLATFORM_VERSION.*major/),
    ]);
    next.version = "2.0";
    expect(compareReports({ base: baseline, head: next, today: "2027-07-01" })).toEqual([]);
  });
  it("allows a referenced type to become exported, disappear with a deprecated caller, or rename on collision", () => {
    // Case (a): unexported referenced type gains export
    const rootA = createTempPackage({
      "src/index.ts": "interface Opts { a: string; }\nexport function run(o: Opts): void {}",
    });
    // Case (b): deprecated export using a referenced type is removed in 2.0 after its window
    const depTag =
      "since 1.0 (2026-12-01); removable from 1.2 and after 2027-06-01. Use nextRun instead.";
    const rootB = createTempPackage({
      "src/index.ts": `interface FOpts { a: string; }\n/** @deprecated ${depTag} */\nexport function oldRun(o?: FOpts): void {}\nexport function keep(): void {}`,
    });
    // Case (c): second unexported type of the same name causes key rename Opts -> Opts@pkg/src/a.ts
    const rootC = createTempPackage({
      "src/a.ts": "export interface Opts { a: string; }\nexport function runA(o: Opts): void {}",
      "src/index.ts": 'export { runA } from "./a";',
    });
    try {
      const baseA = buildReport({ ...options, root: rootA, frozen: true, version: "1.0" });
      writeFileSync(
        join(rootA, "pkg/src/index.ts"),
        "export interface Opts { a: string; }\nexport function run(o: Opts): void {}",
      );
      const headA11 = buildReport({ ...options, root: rootA, frozen: true, version: "1.1" });
      expect(compareReports({ base: baseA, head: headA11, today: "2027-07-01" })).toEqual([]);
      // If Opts also changed when exported, 1.1 must still fail and 2.0 must pass.
      writeFileSync(
        join(rootA, "pkg/src/index.ts"),
        "export interface Opts { a: number; }\nexport function run(o: Opts): void {}",
      );
      const headABreak11 = buildReport({ ...options, root: rootA, frozen: true, version: "1.1" });
      expect(compareReports({ base: baseA, head: headABreak11, today: "2027-07-01" })).toEqual([
        expect.stringMatching(/breaking.*PLATFORM_VERSION.*major/),
      ]);
      const headABreak20 = buildReport({ ...options, root: rootA, frozen: true, version: "2.0" });
      expect(compareReports({ base: baseA, head: headABreak20, today: "2027-07-01" })).toEqual([]);

      const baseB = buildReport({ ...options, root: rootB, frozen: true, version: "1.0" });
      writeFileSync(join(rootB, "pkg/src/index.ts"), "export function keep(): void {}");
      const headB20 = buildReport({ ...options, root: rootB, frozen: true, version: "2.0" });
      expect(compareReports({ base: baseB, head: headB20, today: "2027-07-01" })).toEqual([]);

      const baseC = buildReport({ ...options, root: rootC, frozen: true, version: "1.0" });
      writeFileSync(
        join(rootC, "pkg/src/b.ts"),
        "export interface Opts { b: number; }\nexport function runB(o: Opts): void {}",
      );
      writeFileSync(
        join(rootC, "pkg/src/index.ts"),
        'export { runA } from "./a";\nexport { runB } from "./b";',
      );
      const headC11 = buildReport({ ...options, root: rootC, frozen: true, version: "1.1" });
      expect(headC11.referenced?.["Opts@pkg/src/a.ts"]).toBeDefined();
      expect(headC11.referenced?.["Opts@pkg/src/b.ts"]).toBeDefined();
      expect(compareReports({ base: baseC, head: headC11, today: "2027-07-01" })).toEqual([]);
      // Changing a.ts's Opts alongside the collision must still fail in 1.1 and pass in 2.0.
      writeFileSync(
        join(rootC, "pkg/src/a.ts"),
        "export interface Opts { a: boolean; }\nexport function runA(o: Opts): void {}",
      );
      const headCBreak11 = buildReport({ ...options, root: rootC, frozen: true, version: "1.1" });
      expect(compareReports({ base: baseC, head: headCBreak11, today: "2027-07-01" })).toEqual([
        expect.stringMatching(/breaking.*PLATFORM_VERSION.*major/),
      ]);
      const headCBreak20 = buildReport({ ...options, root: rootC, frozen: true, version: "2.0" });
      expect(compareReports({ base: baseC, head: headCBreak20, today: "2027-07-01" })).toEqual([]);
    } finally {
      rmSync(rootA, { recursive: true, force: true });
      rmSync(rootB, { recursive: true, force: true });
      rmSync(rootC, { recursive: true, force: true });
    }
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
      "src/index.ts": [
        "export class Base extends Error { static own = 1; }",
        "export class Child extends Base {}",
        "export type Probe = typeof Error.thirdPartyStatic;",
      ].join("\n"),
    });
    writeFileSync(
      join(tempRoot, "pkg/tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          module: "ESNext",
          moduleResolution: "Bundler",
          noEmit: true,
          types: ["ambient"],
        },
        include: ["src"],
      }),
    );
    const ambient = join(tempRoot, "pkg/node_modules/@types/ambient");
    mkdirSync(ambient, { recursive: true });
    writeFileSync(
      join(ambient, "package.json"),
      JSON.stringify({ name: "@types/ambient", version: "1.0.0", types: "index.d.ts" }),
    );
    const file = join(ambient, "index.d.ts");
    writeFileSync(file, "interface ErrorConstructor { thirdPartyStatic(): string }");
    try {
      const before = buildReport({ ...options, root: tempRoot });
      expect(before.entries["."]?.Probe?.signature).toBe("() => string");
      expect(before.entries["."]?.Child?.members?.["static own"]?.signature).toBe("number");
      expect(before.entries["."]?.Child?.members?.["static thirdPartyStatic"]).toBeUndefined();
      expect(before.entries["."]?.Child?.members?.message).toBeUndefined();
      expect(before.entries["."]?.Child?.members?.name).toBeUndefined();
      writeFileSync(
        file,
        "interface ErrorConstructor { thirdPartyStatic(): string; newLibraryMember: string }",
      );
      expect(serializeReport(buildReport({ ...options, root: tempRoot }))).toBe(
        serializeReport(before),
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
  it("produces an identical report when checked out below a node_modules directory", () => {
    const files = {
      "src/index.ts":
        "interface Hidden { value: string; }\nexport interface Base { baseProp: Hidden; }\nexport interface Derived extends Base { own: number; }",
    };
    const normalRoot = createTempPackage(files);
    const outer = mkdtempSync(join(tmpdir(), "openmapx-nm-parent-"));
    const nmRoot = join(outer, "node_modules", "workspace");
    const nmPkg = join(nmRoot, "pkg");
    mkdirSync(join(nmPkg, "src"), { recursive: true });
    writeFileSync(
      join(nmPkg, "package.json"),
      readFileSync(join(normalRoot, "pkg/package.json"), "utf8"),
    );
    writeFileSync(
      join(nmPkg, "tsconfig.json"),
      readFileSync(join(normalRoot, "pkg/tsconfig.json"), "utf8"),
    );
    writeFileSync(join(nmPkg, "src/index.ts"), files["src/index.ts"]);
    try {
      const normalReport = buildReport({ ...options, root: normalRoot });
      const nmReport = buildReport({ ...options, root: nmRoot });
      expect(nmReport.referenced?.Hidden?.members?.value?.signature).toBe("string");
      expect(nmReport.entries["."]?.Derived?.members?.baseProp?.signature).toBe("Hidden");
      expect(serializeReport(nmReport)).toBe(serializeReport(normalReport));
    } finally {
      rmSync(normalRoot, { recursive: true, force: true });
      rmSync(outer, { recursive: true, force: true });
    }
  });
  it("collects workspace types reached only through heritage clauses or augmented library members and skips library-typed constants", () => {
    const tempRoot = createTempPackage({
      "src/index.ts": [
        'import type { ExternalBase, ExternalSchema } from "third-party";',
        'declare module "third-party" { interface ExternalBase { extra: AugmentedHidden; } }',
        "interface AugmentedHidden { flag: boolean; }",
        "interface EmptyMarker {}",
        "interface InferredReturn { count: number; }",
        "export interface Marked extends EmptyMarker {}",
        "export class Maker { build() { return {} as InferredReturn; } }",
        "export interface ExtendedLib extends ExternalBase {}",
        "declare const schema: ExternalSchema<{ ok: true }>;",
        "export type Inferred = typeof schema extends ExternalSchema<infer T> ? T : never;",
      ].join("\n"),
    });
    const thirdParty = join(tempRoot, "pkg/node_modules/third-party");
    mkdirSync(thirdParty, { recursive: true });
    writeFileSync(
      join(thirdParty, "package.json"),
      JSON.stringify({ name: "third-party", version: "1.0.0", types: "index.d.ts" }),
    );
    writeFileSync(
      join(thirdParty, "index.d.ts"),
      "export interface ExternalBase { libProp: string; }\nexport interface ExternalSchema<T> { _output: T; }",
    );
    try {
      const built = buildReport({ ...options, root: tempRoot });
      expect(built.referenced?.EmptyMarker).toBeDefined();
      expect(built.referenced?.InferredReturn?.members?.count?.signature).toBe("number");
      expect(built.referenced?.AugmentedHidden?.members?.flag?.signature).toBe("boolean");
      expect(built.referenced?.schema).toBeUndefined();
      expect(built.entries["."]?.Inferred?.signature).toBe("{ ok: true; }");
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
  it("rejects a frozen SDK minor behind its protocol even while the report is stale", () => {
    const tempRoot = createTempPackage({ "src/index.ts": "export const value = 1;" });
    try {
      writeReports({ root: tempRoot, packages, versions });
      const path = join(tempRoot, "pkg/api-report.json");
      const report = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, serializeReport({ ...report, frozen: true }));
      const result = checkReports({
        root: tempRoot,
        packages,
        versions: { ...versions, platform: "1.1" },
        today: "2027-07-01",
      });
      expect(result.failures).toContain("@fixture/temp is 1.0.0 but PLATFORM_VERSION is 1.1.");
      expect(result.failures.some((failure: string) => failure.includes("out of date"))).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
  it("rejects a package version that no longer matches its protocol", () => {
    const tempRoot = createTempPackage({ "src/index.ts": "export const value = 1;" });
    const args = { root: tempRoot, packages, versions, today: "2027-07-01" };
    try {
      writeReports(args);
      const path = join(tempRoot, "pkg/package.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...manifest, version: "0.1.0" }));
      expect(checkReports(args).failures).toContain(
        "@fixture/temp is 0.1.0 but PLATFORM_VERSION is 1.0.",
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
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
      expect(drift.failures.join("\n").match(/api-report:generate/g)).toHaveLength(1);
      expect(drift.failures.join("\n")).toContain("This report is unfrozen;");
      expect(drift.failures.join("\n")).toMatch(/PLATFORM_VERSION/);
      expect(drift.failures.join("\n")).toMatch(/minor/);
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
  it("reports WEB_PLATFORM_VERSION, caps drift detail at 20 names, and reports version-only drift", () => {
    const exports22 = Array.from({ length: 22 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    const tempRoot = createTempPackage({ "src/index.ts": exports22 });
    const webPackages = [{ directory: "pkg", governedBy: "webPlatform" }] as const;
    const args = { root: tempRoot, packages: webPackages, versions, today: "2027-07-01" };
    try {
      const base = buildReport({
        ...options,
        root: tempRoot,
        governedBy: "webPlatform",
        frozen: true,
      });
      writeFileSync(join(tempRoot, "pkg/api-report.json"), serializeReport(base));
      // Version-only drift
      const versionDrift = checkReports({
        ...args,
        versions: { platform: "1.0", webPlatform: "1.1" },
      });
      expect(versionDrift.failures.join("\n")).toContain("(~version)");
      expect(versionDrift.failures.join("\n")).toContain("WEB_PLATFORM_VERSION");
      // >20 drifted names capped at 20
      const changed22 = Array.from({ length: 22 }, (_, i) => `export const v${i} = ${i + 1};`).join(
        "\n",
      );
      writeFileSync(join(tempRoot, "pkg/src/index.ts"), changed22);
      const manyDrift = checkReports(args);
      expect(manyDrift.failures[0]).toContain("and 2 more");
      expect(manyDrift.failures[0]).not.toContain("~v8");
      expect(manyDrift.failures[0]).not.toContain("~v9");
      expect(manyDrift.failures.join("\n")).toMatch(
        /Removed or changed \(-, ~\).*major.*WEB_PLATFORM_VERSION/,
      );
      expect(manyDrift.failures.join("\n").match(/api-report:generate/g)).toHaveLength(1);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
  it("requires a minor for optional additions on referenced types and counts host-implemented additions in notices", () => {
    const tempRoot = createTempPackage({
      "src/index.ts": [
        "interface Hidden { a: string; }",
        "/** @hostImplemented */",
        "export interface HostCtx { id: string; }",
        "export function run(h: Hidden): void {}",
      ].join("\n"),
    });
    const args = { root: tempRoot, packages, versions, today: "2027-07-01" };
    try {
      const base = buildReport({ ...options, root: tempRoot, frozen: true, version: "1.0" });
      writeFileSync(
        join(tempRoot, "pkg/src/index.ts"),
        [
          "interface Hidden { a: string; extra?: number; }",
          "/** @hostImplemented */",
          "export interface HostCtx { id: string; nextMethod(): void; }",
          "export function run(h: Hidden): void {}",
        ].join("\n"),
      );
      const headSame = buildReport({ ...options, root: tempRoot, frozen: true, version: "1.0" });
      expect(compareReports({ base, head: headSame, today: "2027-07-01" })).toEqual([
        expect.stringMatching(/2 entries or optional members added.*PLATFORM_VERSION.*minor/),
      ]);
      writeFileSync(join(tempRoot, "pkg/api-report.json"), serializeReport(headSame));
      const checked = checkReports({ ...args, base: () => base });
      expect(checked.notices).toEqual([
        expect.stringMatching(/2 entries or optional members added/),
      ]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
