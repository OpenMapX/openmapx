import { describe, expect, it } from "vitest";
import { buildArtifact } from "../generate";

describe("buildArtifact", () => {
  it("produces a v3 artifact with a plausible number of brands", () => {
    const artifact = buildArtifact();
    expect(artifact.v).toBe(3);
    expect(artifact.license).toContain("BSD-3-Clause");
    expect(artifact.brands.length).toBeGreaterThan(20_000);
  });

  it("is deterministic — two builds serialize identically", () => {
    expect(JSON.stringify(buildArtifact())).toBe(JSON.stringify(buildArtifact()));
  });

  it("stores each distinct origin map once", () => {
    const { brands, origins } = buildArtifact();
    expect(new Set(origins.map((fields) => JSON.stringify(fields))).size).toBe(origins.length);
    expect(new Set(brands.map((brand) => brand.origins)).size).toBe(origins.length);
    for (const brand of brands) {
      const fields = Object.keys(brand).filter((field) => field !== "origins");
      expect(Object.keys(origins[brand.origins] ?? {})).toEqual(fields);
    }
  });

  it("never emits a Facebook or Twitter logo URL", () => {
    const serialized = JSON.stringify(buildArtifact());
    expect(serialized).not.toContain("facebook.com");
    expect(serialized).not.toContain("graph.facebook");
    expect(serialized).not.toContain("twimg.com");
  });

  it("stores bare Commons filenames, not URLs", () => {
    const withLogo = buildArtifact().brands.filter((b) => b.logoFile);
    expect(withLogo.length).toBeGreaterThan(5_000);
    for (const brand of withLogo.slice(0, 200)) {
      expect(brand.logoFile).not.toContain("http");
      expect(brand.logoFile).not.toContain("/");
    }
  });

  it("normalizes matchNames to lowercase without diacritics", () => {
    for (const brand of buildArtifact().brands.slice(0, 500)) {
      for (const name of brand.matchNames) {
        expect(name).toBe(name.toLowerCase());
        expect(name).not.toMatch(/[̀-ͯ]/);
      }
    }
  });

  it("gives every entry at least one kind", () => {
    for (const brand of buildArtifact().brands.slice(0, 500)) {
      expect(brand.kind.length).toBeGreaterThan(0);
    }
  });
});

it("records selected source origins for Wikidata fields and NSI fallback names at generation", () => {
  const artifact = buildArtifact({
    version: "fixture",
    nsi: {
      "brands/shop/test": {
        items: [
          { displayName: "NSI one", tags: { "brand:wikidata": "Q1", shop: "test" } },
          { displayName: "NSI fallback", tags: { "brand:wikidata": "Q2", shop: "test" } },
        ],
      },
    },
    wikidata: {
      Q1: {
        label: "Selected Wikidata name",
        description: "Selected description",
        officialWebsites: ["https://brand.example"],
        logos: { wikidata: "https://commons.wikimedia.org/wiki/Special:FilePath/Logo.svg" },
      },
    },
  });
  const described = (qid: string) => {
    const brand = artifact.brands.find((candidate) => candidate.qid === qid);
    return { name: brand?.name, origins: artifact.origins[brand?.origins ?? -1] };
  };
  expect(described("Q1")).toMatchObject({
    name: "Selected Wikidata name",
    origins: {
      name: ["name-suggestion-index", "wikidata"],
      description: ["name-suggestion-index", "wikidata"],
      website: ["name-suggestion-index", "wikidata"],
      logoFile: ["name-suggestion-index", "wikidata"],
      matchNames: ["name-suggestion-index"],
    },
  });
  expect(described("Q2")).toMatchObject({
    name: "NSI fallback",
    origins: { name: ["name-suggestion-index"] },
  });
  expect(artifact.inputHashes.wikidata).toMatch(/^[a-f0-9]{64}$/);
  expect(artifact.sourceCredits.map((receipt) => receipt.sourceId)).toEqual([
    "name-suggestion-index",
    "wikidata",
  ]);
});
