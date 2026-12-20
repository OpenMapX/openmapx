import { describe, expect, it } from "vitest";
import { findCodeHygieneFindings, scanCodeHygiene } from "./check-code-hygiene.ts";

describe("code-hygiene policy gate", () => {
  it("flags divider comments using dashes, equals, or box-drawing rules", () => {
    const source = [
      "// Normal section comment",
      "// -------- Section A --------",
      "// ==== Section B ====",
      "// ──────── Section C",
      "const ok = 1;",
    ].join("\n");

    expect(findCodeHygieneFindings("apps/api/src/example.ts", source)).toEqual([
      {
        file: "apps/api/src/example.ts",
        line: 2,
        rule: "divider-comment",
        snippet: "// -------- Section A --------",
      },
      {
        file: "apps/api/src/example.ts",
        line: 3,
        rule: "divider-comment",
        snippet: "// ==== Section B ====",
      },
      {
        file: "apps/api/src/example.ts",
        line: 4,
        rule: "divider-comment",
        snippet: "// ──────── Section C",
      },
    ]);
  });

  it("flags stale eslint-disable directives in line and block comments", () => {
    const source = [
      "// eslint-disable-next-line react-hooks/exhaustive-deps",
      "/* eslint-disable no-console */",
      "// biome-ignore lint/suspicious/noExplicitAny: reasoned",
    ].join("\n");

    expect(findCodeHygieneFindings("apps/web/src/example.tsx", source)).toEqual([
      {
        file: "apps/web/src/example.tsx",
        line: 1,
        rule: "eslint-disable",
        snippet: "// eslint-disable-next-line react-hooks/exhaustive-deps",
      },
      {
        file: "apps/web/src/example.tsx",
        line: 2,
        rule: "eslint-disable",
        snippet: "/* eslint-disable no-console */",
      },
    ]);
  });

  it("ignores divider and eslint-disable text inside string and template literals", () => {
    const source = [
      'const fixture = "// eslint-disable-next-line demo";',
      'const blockFixture = "/* eslint-disable no-console */";',
      "const divider = '// -------- not a comment --------';",
      "const multi = `\n// ---- template line ----\n// eslint-disable-next-line demo\n`;",
      "export const all = [fixture, blockFixture, divider, multi];",
    ].join("\n");

    expect(findCodeHygieneFindings("apps/web/src/fixture.ts", source)).toEqual([]);
  });

  it("skips generated and fixture paths", () => {
    const dirty = "// ---- divider ----\n// eslint-disable-next-line foo\n";
    expect(findCodeHygieneFindings("packages/core/src/api/generated/x.ts", dirty)).toEqual([]);
    expect(findCodeHygieneFindings("apps/api/src/__fixtures__/x.ts", dirty)).toEqual([]);
    expect(findCodeHygieneFindings("docs/README.md", dirty)).toEqual([]);
  });

  it("passes on the current repository", () => {
    expect(scanCodeHygiene()).toEqual([]);
  });
});
