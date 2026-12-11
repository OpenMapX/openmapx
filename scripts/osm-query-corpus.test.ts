import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildOsmQueryCorpus } from "./osm-query-corpus.ts";

const corpusPath = new URL("./osm-query-corpus.json", import.meta.url);
// A blocklist of known unsupported constructs, not a proof of grammar coverage.
// regol-server executes every corpus entry in the Part B5 / D6 runtime gates.
const blockedConstructs = [
  ["way-node recursion", /node\s*\(w[.)]/, "node(w.roads);"],
  ["downward recursion", />\s*;/, ">;"],
  ["upward recursion", /<\s*;/, "<;"],
  ["direct element IDs", /\b(?:rel|relation|node|way|nwr|area)\s*\(\s*\d+\s*\)/, "nwr(123);"],
  ["area tag selectors", /\barea\s*\[/, 'area["name"="Neuss"];'],
  ["is_in", /\bis_in\b/, "is_in(51.2,6.7);"],
  ["map_to_area", /\bmap_to_area\b/, "map_to_area;"],
  ["foreach", /\bforeach\b/, "foreach(out;);"],
  ["convert", /\bconvert\b/, "convert item ::=::;"],
  ["make", /\bmake\b/, "make item count=count(nodes);"],
  ["polygon filters", /\(\s*poly\s*:/, 'node(poly:"51.2 6.7 51.3 6.7 51.2 6.8");'],
  ["newer filters", /\(\s*newer\b/, 'node(newer:"2026-01-01T00:00:00Z");'],
  ["changed filters", /\(\s*changed\b/, 'node(changed:"2026-01-01T00:00:00Z");'],
  ["user filters", /\(\s*user\b/, 'node(user:"example");'],
  ["metadata output", /\bout\b[^;]*\bmeta\b/, "out meta;"],
  ["skeleton output", /\bout\b[^;]*\bskel\b/, "out skel;"],
  ["quadtile output", /\bout\b[^;]*\bqt\b/, "out body qt;"],
  [
    "id evaluator in if",
    /\(\s*if\s*:[^;]*\bid\s*\(\s*\)/,
    "node(if: count_tags() > 0 && id() > 1);",
  ],
] as const;

// Quoted keys and values can contain any of the words above, so blank them before matching.
const withoutQuotedStrings = (ql: string) => ql.replace(/"(?:[^"\\]|\\.)*"/g, '""');

const isBlocked = (ql: string) =>
  blockedConstructs.some(([, pattern]) => pattern.test(withoutQuotedStrings(ql)));

describe("OSM query corpus", () => {
  it("corpus file is current", () => {
    expect(JSON.parse(readFileSync(corpusPath, "utf8"))).toEqual(buildOsmQueryCorpus());
  });

  it("contains none of the known unsupported constructs", () => {
    for (const entry of buildOsmQueryCorpus()) {
      for (const [label, pattern] of blockedConstructs) {
        expect(withoutQuotedStrings(entry.ql), `${entry.id}: ${label}`).not.toMatch(pattern);
      }
    }
  });

  it.each(blockedConstructs)("blocklist rejects %s", (_label, pattern, sample) => {
    expect(withoutQuotedStrings(sample)).toMatch(pattern);
  });

  it.each([
    "node(50,6,52,7);",
    'node["is_in"="Neuss"];',
    'node["brand"="make"];',
    'node["name"~"foreach|convert"];',
    'node["name"="A (user) note"];',
    'node["name"="Way out meta"];',
    'way["area"="yes"];',
  ])("blocklist accepts %s", (ql) => {
    expect(isBlocked(ql)).toBe(false);
  });

  it.each(["rel", "relation", "node", "way", "nwr", "area"])(
    "blocks direct %s ID selectors",
    (type) => {
      expect(isBlocked(`${type}(123);`)).toBe(true);
    },
  );

  it("blocks a direct id evaluator as well as one after another function call", () => {
    expect(isBlocked("node(if: id() > 1);")).toBe(true);
    expect(isBlocked("node(if: count_tags() > 0 && id() > 1);")).toBe(true);
  });

  it("hiking entry uses a route relation inside the fixture area", () => {
    // osmium getid area.osm.pbf r899188: route=hiking, Neusserfurth Rundweg A3.
    const hiking = buildOsmQueryCorpus().find((entry) => entry.id === "hiking");
    expect(hiking?.ql).toContain('relation(id:899188)["route"]');
    expect(hiking?.ql).not.toContain("68443");
  });

  it("covers structured filter predicates and all three element types", () => {
    const ql = buildOsmQueryCorpus().find((entry) => entry.id === "poi-filter")?.ql;
    for (const fragment of [
      '["brand"]',
      '["name"~"Aral|Shell"]',
      '["disused"!~"."]',
      '["access"!~"private|no"]',
      '["wheelchair"!="no"]',
      "relation[",
    ]) {
      expect(ql).toContain(fragment);
    }
  });

  it("covers the empty tag-set preset's empty union", () => {
    const ql = buildOsmQueryCorpus().find((entry) => entry.id === "poi-preset-empty")?.ql;
    expect(ql).toMatch(/;\n\(\n\);\n/);
  });

  it("ids are unique", () => {
    const ids = buildOsmQueryCorpus().map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(17);
  });
});
