import { describe, expect, it } from "vitest";
import { findCodeHygieneFindings } from "./check-code-hygiene.ts";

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
});

describe("punctuation in project text", () => {
  it.each([
    ["packages/i18n/locales/en.json", '"offline": "Offline — retry"'],
    ["integrations/map/strings/de.json", '"hint": "Keine Daten – später versuchen"'],
    ["apps/web/src/View.tsx", "<p>Results&mdash;try again</p>"],
    ["apps/mobile/Widget.swift", 'Text("Offline—retry")'],
    ["scripts/build.mjs", `const log = \`Failed – \${reason}\`;`],
    ["docs/docs/setup.mdx", "See the guide &#8211; then run the checks."],
    ["README.md", "Run it&#x2014;then check."],
    ["apps/api/src/example.ts", "/* Recovery—retry */"],
    ["infra/docker/compose.yml", "# Retry – only once"],
    ["services/provider/service.json", String.raw`"description": "First \u2014 second"`],
    ["src/app.ts", String.raw`return "Before\u{2013}after"`],
    ["CONTRIBUTING.md", "10–20 minutes — or longer."],
  ])("reports prose in %s on its own line", (file, line) => {
    expect(findCodeHygieneFindings(file, `\n\n${line}\n`)).toEqual([
      { file, line: 3, rule: "prose-dash", snippet: line },
    ]);
  });

  it.each([
    ["docs/time.md", "Allow 5–10 minutes for setup."],
    ["packages/i18n/locales/en.json", '"pages": "{from, number}–{to, number}"'],
    ["apps/web/table.tsx", 'return value ?? "—";'],
    ["apps/api/src/example.ts", "const span = end - start; // server-side check"],
    ["apps/api/src/__fixtures__/source.json", '"text": "Upstream — as published"'],
    ["packages/core/src/api/generated/client.ts", "// Generated — do not edit."],
  ])("keeps legitimate notation and external text in %s", (file, source) => {
    expect(findCodeHygieneFindings(file, source)).toEqual([]);
  });
});

describe("punctuation exceptions", () => {
  it("recognises formatted currency ranges while still checking nearby prose", () => {
    const source = [
      "price: range",
      "  .map((amount) => formatMoney(amount, tariff.currency, locale))",
      '  .join("–"),',
      'label: facts.join("–"),',
    ].join("\n");
    expect(findCodeHygieneFindings("apps/web/src/prices.ts", source)).toEqual([
      {
        file: "apps/web/src/prices.ts",
        line: 4,
        rule: "prose-dash",
        snippet: 'label: facts.join("–"),',
      },
    ]);
  });

  it.each([
    ["apps/web/src/trips.ts", `const label = \`\${departure} – \${arrival}\`;`],
    ["apps/web/src/hours.ts", `const hours = \`\${startTime} – \${endTime}\`;`],
    ["packages/core/src/search.test.ts", 'expect(normalize("MÜNCHEN—Hbf")).toBe("munchen hbf");'],
    ["apps/web/src/parser.ts", 'text.replace(/[–—]/g, "-")'],
    ["apps/web/src/table.tsx", "<td>—</td>"],
    ["integrations/map/manifest.json", '"name": "Open Government Licence – Canada"'],
  ])("recognises notation and input data in %s", (file, source) => {
    expect(findCodeHygieneFindings(file, source)).toEqual([]);
  });

  it.each([
    ["apps/web/src/labels.ts", 'facts.join(" — ")'],
    ["apps/web/src/labels.ts", 'facts.join("—")'],
    ["apps/web/src/labels.ts", 'facts.join("–")'],
    ["apps/web/src/labels.ts", 'labels.map((label) => label.trim()).join("–")'],
    ["apps/web/src/labels.ts", "<td>{departure} – {status}</td>"],
    ["apps/web/src/labels.ts", 'const label = name + "–" + city;'],
    ["docs/guide.md", "5–10–15 minutes — see below"],
    ["apps/web/src/labels.ts", 'facts.join(" – ")'],
    ["apps/web/src/labels.ts", 'facts.filter(Boolean).join(" – ")'],
    ["apps/web/src/labels.ts", "<td>{t(name)} – {t(status)}</td>"],
    ["apps/web/src/labels.ts", "<p>{title} – {author}</p>"],
    ["apps/web/src/labels.ts", "const t = '3–5 — always'"],
    ["apps/web/src/table.tsx", "<td>{name} — {status}</td>"],
    ["apps/web/src/parser.ts", 'text.replace(/[–—]/g, "-"); // normalize — before lookup'],
    ["packages/core/src/search.test.ts", '// try "MÜNCHEN—Hbf" before lookup'],
    ["packages/core/src/search.test.ts", 'it("strings — unicode", () => {})'],
    ["scripts/demo.ts", 'const state = "—"; // missing — retry'],
    ["docs/guide.md", "Open Government Licence – Canada — see below."],
  ])("still catches prose next to exceptions in %s", (file, source) => {
    expect(findCodeHygieneFindings(file, source)).toMatchObject([{ rule: "prose-dash" }]);
  });
});
