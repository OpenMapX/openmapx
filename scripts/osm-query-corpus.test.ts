import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildOsmQueryCorpus } from "./osm-query-corpus.ts";

const corpusPath = new URL("./osm-query-corpus.json", import.meta.url);
const forbidden =
  /node\(w[.)]|>;|<;|\b(rel|relation|node|way)\(\d+\)|out[^;]*\bmeta\b|\(if:[^)]*id\(\)/;

describe("OSM query corpus", () => {
  it("corpus file is current", () => {
    expect(JSON.parse(readFileSync(corpusPath, "utf8"))).toEqual(buildOsmQueryCorpus());
  });

  it("no construct outside the shared subset", () => {
    for (const entry of buildOsmQueryCorpus()) {
      expect(entry.ql, entry.id).not.toMatch(forbidden);
    }
  });

  it("hiking entry uses a route relation inside the fixture area", () => {
    // osmium getid area.osm.pbf r899188: route=hiking, Neusserfurth Rundweg A3.
    const hiking = buildOsmQueryCorpus().find((entry) => entry.id === "hiking");
    expect(hiking?.ql).toContain('relation(id:899188)["route"]');
    expect(hiking?.ql).not.toContain("68443");
  });

  it("ids are unique", () => {
    const ids = buildOsmQueryCorpus().map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(16);
  });
});
