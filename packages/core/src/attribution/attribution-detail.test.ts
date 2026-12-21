import { describe, expect, it } from "vitest";
import type { Attribution } from "../types/dataSource";
import { buildAttributionPresentation } from "./attribution";
import {
  mergeAttributionDetails,
  projectAttributionPresentations,
} from "./attribution-presentation";

const receipt = (notice: string): Attribution => ({
  sourceId: "observatory",
  name: "Observatory",
  url: "https://site.test/",
  licensing: {
    version: 1,
    bindings: [
      {
        scope: "data",
        subject: "Readings",
        license: { kind: "unknown" },
        notice,
        conditions: ["Preserve dates"],
      },
    ],
  },
});
const build = (a: Attribution) => buildAttributionPresentation(a, "content");
describe("complete credit projection", () => {
  it("retains unnamed grants, their conditions and both notices through a second projection", () => {
    const a = build(receipt("Notice A")),
      b = build(receipt("Notice B"));
    expect(a.visibleHtml).toContain("Notice A");
    const merged = projectAttributionPresentations([a, b]);
    expect(merged.details).toHaveLength(1);
    expect(merged.details[0]?.html).toContain("Notice B");
    expect(merged.fullHtml.join(" ")).toContain("Preserve dates");
    expect(mergeAttributionDetails(merged.details)).toEqual(merged.details);
    expect(a.fullHtml).not.toContain("Notice B");
  });
  it("retains an independent fragment alongside a structured presentation", () => {
    const initial = build(receipt("Notice A"));
    const extra = {
      ...initial,
      fullHtml: 'Archive record <a href="https://archive.test/">History</a>',
    };
    const output = projectAttributionPresentations([initial, extra, build(receipt("Notice B"))]);
    expect(output.fullHtml[0]).toContain("https://archive.test/");
    expect(output.fullHtml[0]?.match(/Notice A/g)).toHaveLength(1);
    expect(output.fullHtml[0]).toContain("Notice B");
  });
  it("keeps the original source, time and supplemental links in static output", async () => {
    const { serializeAttributionDetail } = await import("./attribution-detail");
    const a = build({
      ...receipt("A"),
      modified: true,
      retrievedAt: "2026-03-07T10:00:00Z",
      attributionText: '<a href="https://site.test/">Sponsor</a>',
    });
    const text = serializeAttributionDetail(
      {
        attribution: a.detail,
        html: 'More <a href="javascript:alert(1)">unsafe</a>',
        links: [{ label: "Licence", url: "https://other.test/" }],
      },
      { modified: "geändert" },
      "text",
    );
    for (const word of [
      "Observatory",
      "geändert",
      "More unsafe",
      "Sponsor",
      "Licence",
      "https://other.test/",
      "2026-03-07T10:00:00Z",
    ])
      expect(text).toContain(word);
    expect(text).not.toMatch(/<a|javascript:/);
  });
  it("never revokes a service-only change notice by adding public domain data", () => {
    const source = { sourceId: "x", name: "X", modified: true } as const;
    const a = build({
      ...source,
      licensing: {
        version: 1,
        bindings: [{ scope: "service", subject: "API", license: { kind: "unknown" } }],
      },
    });
    const b = build({
      ...source,
      licensing: {
        version: 1,
        bindings: [
          { scope: "data", subject: "Archive", license: { kind: "spdx", expression: "CC0-1.0" } },
        ],
      },
    });
    for (const items of [
      [a, b],
      [b, a],
    ]) {
      const group = projectAttributionPresentations(items);
      expect(group.details).toHaveLength(2);
      expect(
        mergeAttributionDetails(group.details)
          .map((e) => e.html)
          .filter((html) => html.includes("data modified")),
      ).toHaveLength(1);
    }
  });
});
it("keeps otherwise equivalent sources and their branding distinct until visible projection", () => {
  const a = receipt("A");
  const group = projectAttributionPresentations([build(a), build({ ...a, sourceId: "branded" })]);
  expect(group.details.map((e) => e.attribution?.sourceId)).toEqual(["observatory", "branded"]);
  expect(group.visible).toHaveLength(1);
  expect(group.visible[0]?.logos).toEqual(["source:observatory", "source:branded"]);
});
