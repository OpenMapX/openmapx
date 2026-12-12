import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildOsmQueryCorpus } from "./osm-query-corpus.ts";

const corpusPath = new URL("./osm-query-corpus.json", import.meta.url);
// Navigation and winter sports cannot expand ways to untagged vertices
// without feature records. Hiking uses (id:...) instead of a bare numeric ID.
// The pinned regol-server runs the complete corpus in CI.
const incompatible = /\bnode\s*\(\s*w[.)]|>\s*;|\b(?:rel|relation|node|way|nwr)\s*\(\s*\d+\s*\)/;
const withoutQuotedStrings = (ql: string) => ql.replace(/"(?:[^"\\]|\\.)*"/g, '""');

describe("OSM query corpus", () => {
  it("corpus file is current", () => {
    expect(JSON.parse(readFileSync(corpusPath, "utf8"))).toEqual(buildOsmQueryCorpus());
  });

  it("avoids standalone way-node expansion and bare ID selectors", () => {
    for (const { id, ql } of buildOsmQueryCorpus()) {
      expect(withoutQuotedStrings(ql), id).not.toMatch(incompatible);
    }
  });

  it.each(["node(w.roads);", ">;", "relation(123);"])("rejects %s", (ql) => {
    expect(withoutQuotedStrings(ql)).toMatch(incompatible);
  });

  it("ignores quoted text and allows set intersections, ID filters and output modifiers", () => {
    const ql = String.raw`node.alerts(w.roads);relation(id:123)["name"="A \"node(w.roads);\" >; relation(123)"];out skel qt;`;
    expect(withoutQuotedStrings(ql)).not.toMatch(incompatible);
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

  it("ids are unique", () => {
    const ids = buildOsmQueryCorpus().map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(16);
  });
});
