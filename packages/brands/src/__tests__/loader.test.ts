import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { afterEach, describe, expect, it, vi } from "vitest";

describe("loadBrandIndex", () => {
  afterEach(() => {
    vi.doUnmock("node:fs");
    vi.resetModules();
  });

  it("throws for an artifact of another version", async () => {
    vi.resetModules();
    vi.doMock("node:fs", () => ({
      readFileSync: () =>
        JSON.stringify({
          v: 2,
          source: "test",
          licensing: licensingFromDeclaration("test", undefined),
          brands: [],
        }),
    }));

    const { loadBrandIndex } = await import("../loader");
    expect(() => loadBrandIndex()).toThrow(/Unsupported brand artifact version: 2/);
  });
});

it("hydrates the selected artifact field origins into receipts no caller can change", async () => {
  vi.resetModules();
  const nsi = { sourceId: "name-suggestion-index", name: "Captured NSI" };
  const wd = { sourceId: "wikidata", name: "Captured Wikidata" };
  vi.doMock("node:fs", () => ({
    readFileSync: () =>
      JSON.stringify({
        v: 3,
        source: "fixture",
        sourceCredits: [nsi, wd],
        origins: [
          { qid: [nsi.sourceId], name: [nsi.sourceId], kind: [] },
          { qid: [nsi.sourceId], name: [nsi.sourceId, wd.sourceId], kind: [] },
        ],
        brands: [
          { qid: "Q1", name: "Selected WD name", kind: ["brand"], origins: 1 },
          { qid: "Q2", name: "NSI name", kind: ["brand"], origins: 0 },
        ],
      }),
  }));
  const { loadBrandIndex } = await import("../loader");
  const index = loadBrandIndex();
  expect(index.source).toBe("fixture");
  const [entry, other] = index.entries;
  if (!entry || !other) throw new Error("missing brand entry");
  expect(entry).not.toHaveProperty("origins");
  expect(entry.fieldContributors?.name).toEqual([nsi, wd]);
  expect(entry.fieldContributors?.kind).toEqual([]);
  expect(entry.contributors).toEqual([nsi, wd]);
  expect(other.fieldContributors?.name).toEqual([nsi]);
  expect(other.contributors).toEqual([nsi]);
  const capturedName = entry.fieldContributors?.name?.[0];
  if (!capturedName) throw new Error("missing captured name receipt");
  expect(() => {
    capturedName.name = "Mutated field receipt";
  }).toThrow(TypeError);
  expect(entry.fieldContributors?.qid?.[0]?.name).toBe("Captured NSI");
  vi.doUnmock("node:fs");
  vi.resetModules();
});

it("rejects a brand that references unknown origins", async () => {
  vi.resetModules();
  vi.doMock("node:fs", () => ({
    readFileSync: () =>
      JSON.stringify({
        v: 3,
        source: "fixture",
        sourceCredits: [],
        origins: [],
        brands: [{ qid: "Q1", name: "Orphan", kind: ["brand"], origins: 0 }],
      }),
  }));
  const { loadBrandIndex } = await import("../loader");
  expect(() => loadBrandIndex()).toThrow(/Unknown brand origins for Q1/);
  vi.doUnmock("node:fs");
  vi.resetModules();
});
