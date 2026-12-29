import {
  captureFieldContributors,
  contributorsForFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { describe, expect, it, vi } from "vitest";
import type { BrandSummary } from "../../types/brand";
import type { DataSourceBranding } from "../../types/dataSource";
import { brandToFilter, gapFillBranding, withBrandingContributors } from "../brandFilter";
import { validateOverpassFilter } from "../overpassFilter";

describe("brandToFilter", () => {
  it("emits one selector for a brand-only identity", () => {
    expect(brandToFilter({ qid: "Q41171", kind: ["brand"] })).toEqual({
      selectors: [{ tags: [{ key: "brand:wikidata", op: "=", value: "Q41171" }] }],
    });
  });

  it("emits one selector per kind, in a stable order", () => {
    const filter = brandToFilter({ qid: "Q1", kind: ["operator", "brand", "network"] });
    expect(filter.selectors.map((s) => s.tags[0]?.key)).toEqual([
      "brand:wikidata",
      "network:wikidata",
      "operator:wikidata",
    ]);
    for (const selector of filter.selectors) {
      expect(selector.tags[0]?.value).toBe("Q1");
    }
  });

  it("produces a filter that passes validation", () => {
    const result = validateOverpassFilter(
      brandToFilter({ qid: "Q1", kind: ["brand", "operator"] }),
    );
    expect(result.ok).toBe(true);
  });

  it("falls back to the brand key when kind is empty", () => {
    expect(brandToFilter({ qid: "Q1", kind: [] }).selectors).toEqual([
      { tags: [{ key: "brand:wikidata", op: "=", value: "Q1" }] },
    ]);
  });
});

describe("gapFillBranding", () => {
  const catalogued = { qid: "Q1", name: "Catalogued Brand", logoFile: "Catalogued Brand Logo.svg" };
  const resolvableTags = { "brand:wikidata": "Q1" };

  it("never overwrites an existing logoUrl, even when the tags resolve a catalog brand", () => {
    const existing = { name: "Feed's Own Name", logoUrl: "https://feed.example/logo.png" };
    const resolveBrand = vi.fn(() => catalogued);

    expect(gapFillBranding(existing, resolvableTags, resolveBrand)).toBe(existing);
  });

  it("keeps catalog identity without creating an uncredited Commons logo", () => {
    const existing = { name: "Feed's Own Name", color: "#ff0000" };
    const resolveBrand = vi.fn(() => catalogued);

    expect(gapFillBranding(existing, resolvableTags, resolveBrand)).toEqual({
      name: "Feed's Own Name",
      color: "#ff0000",
      catalogueLogo: { qid: "Q1", file: catalogued.logoFile },
      contributors: [],
      fieldContributors: { name: [], color: [], "catalogueLogo.qid": [], "catalogueLogo.file": [] },
    });
  });

  it("fills in the catalog name without uncredited logo bytes", () => {
    const resolveBrand = vi.fn(() => catalogued);

    expect(gapFillBranding(undefined, resolvableTags, resolveBrand)).toEqual({
      name: catalogued.name,
      contributors: [],
      fieldContributors: { name: [], "catalogueLogo.qid": [], "catalogueLogo.file": [] },
      catalogueLogo: { qid: "Q1", file: catalogued.logoFile },
    });
  });

  it("returns undefined when existing is undefined and nothing resolves", () => {
    const resolveBrand = vi.fn(() => undefined);

    expect(gapFillBranding(undefined, undefined, resolveBrand)).toBeUndefined();
  });
});

it("captures label and file selection independently without uncredited image bytes", () => {
  const name = { sourceId: "wikidata", name: "Actual label supplier" };
  const logo = { sourceId: "hidden-logo", name: "Hidden filename" };
  const branding = gapFillBranding(undefined, {}, () => ({
    qid: "Q1",
    name: "Catalogue supplied brand",
    logoFile: "Logo.svg",
    contributors: [name, logo],
    fieldContributors: { qid: [name], name: [name], logoFile: [logo] },
  }));
  expect(branding).toMatchObject({
    name: "Catalogue supplied brand",
    contributors: [name, logo],
    fieldContributors: {
      name: [name],
      "catalogueLogo.qid": [name],
      "catalogueLogo.file": [logo],
    },
  });
  expect(branding?.logoUrl).toBeUndefined();
});

it("preserves a place label while projecting the catalogue's selected logo field only", async () => {
  const { brandForPlaceLogo } = await import("../brandFilter");
  const placeCredit = { sourceId: "place", name: "Place label" },
    fileHint = { sourceId: "wikidata", name: "Selected file hint" },
    hidden = { sourceId: "hidden", name: "Hidden catalogue description" };
  const row = brandForPlaceLogo(
    {
      name: "Place name",
      contributors: [placeCredit],
      fieldContributors: { name: [placeCredit], "osmTags.brand:wikidata": [placeCredit] },
    },
    {
      qid: "Q1",
      name: "Different catalogue name",
      kind: ["brand"],
      logoFile: "Logo.svg",
      contributors: [fileHint, hidden],
      fieldContributors: { logoFile: [fileHint], name: [hidden], description: [hidden] },
    },
    "Q1",
    "brand",
  );
  expect(row.name).toBe("Place name");
  expect(row.fieldContributors?.name).toEqual([placeCredit]);
  expect(row.fieldContributors?.logoFile).toEqual([fileHint]);
  expect(row.contributors).not.toContainEqual(hidden);
});

it("carries a captured catalogue logo reference without manufacturing image URLs", () => {
  const label = { sourceId: "label", name: "Catalogue label" };
  const file = { sourceId: "selection", name: "Selected file" };
  const branding = gapFillBranding({ name: "Feed label" }, {}, () => ({
    qid: "Q1",
    name: "Catalogue label",
    logoFile: "Logo.svg",
    fieldContributors: { qid: [label], name: [label], logoFile: [file] },
  }));
  expect(branding).toMatchObject({
    name: "Feed label",
    catalogueLogo: { qid: "Q1", file: "Logo.svg" },
    fieldContributors: { "catalogueLogo.qid": [label], "catalogueLogo.file": [file] },
  });
  expect(branding?.logoUrl).toBeUndefined();
});

it("preserves an existing captured file selection and supplied image without relabelling", () => {
  const resolve = vi.fn(() => ({ qid: "Q2", name: "Other catalogue", logoFile: "Other.svg" }));
  for (const existing of [
    { name: "Supplied", catalogueLogo: { qid: "Q1", file: "Captured.svg" } },
    { name: "Supplied", imageUrl: "https://feed.test/image.png" },
  ])
    expect(gapFillBranding(existing, {}, resolve)).toBe(existing);
  expect(resolve).not.toHaveBeenCalled();
});

describe("gapFillBranding and withBrandingContributors differential parity", () => {
  type CataloguedInput = Pick<
    BrandSummary,
    "qid" | "name" | "logoFile" | "contributors" | "fieldContributors"
  >;

  function referenceGapFillBranding(
    existing: DataSourceBranding | undefined,
    osmTags: Record<string, string> | undefined,
    resolveBrand: (tags: Record<string, string> | undefined) => CataloguedInput | undefined,
  ): DataSourceBranding | undefined {
    if (existing?.logoUrl || existing?.imageUrl || existing?.catalogueLogo) return existing;
    const catalogued = resolveBrand(osmTags);
    if (!catalogued) return existing;
    const fieldContributors = {
      ...Object.fromEntries(
        Object.keys(existing ?? {})
          .filter((field) => !["contributors", "fieldContributors"].includes(field))
          .flatMap((field) => Object.entries(captureFieldContributors(existing ?? {}, field))),
      ),
      ...(existing?.name === undefined ? captureFieldContributors(catalogued, "name") : {}),
      ...(catalogued.logoFile
        ? {
            ...captureFieldContributors(catalogued, "qid", "catalogueLogo.qid"),
            ...captureFieldContributors(catalogued, "logoFile", "catalogueLogo.file"),
          }
        : {}),
    };
    return {
      ...existing,
      name: existing?.name ?? catalogued.name,
      ...(catalogued.logoFile
        ? { catalogueLogo: { qid: catalogued.qid, file: catalogued.logoFile } }
        : {}),
      fieldContributors,
      contributors: contributorsForFields(fieldContributors, Object.keys(fieldContributors)),
    };
  }

  function referenceWithBrandingContributors<
    T extends {
      contributors?: BrandSummary["contributors"];
      fieldContributors?: BrandSummary["fieldContributors"];
      branding?: DataSourceBranding;
    },
  >(record: T): T {
    if (!record.branding?.contributors && !record.branding?.fieldContributors) return record;
    const fieldContributors = {
      ...Object.fromEntries(
        Object.keys(record)
          .filter((field) => !["contributors", "fieldContributors", "branding"].includes(field))
          .flatMap((field) => Object.entries(captureFieldContributors(record, field))),
      ),
      branding: snapshotContributors(record.branding.contributors ?? []),
      ...Object.fromEntries(
        Object.keys(record.branding)
          .filter((field) => !["contributors", "fieldContributors"].includes(field))
          .flatMap((field) =>
            Object.entries(
              captureFieldContributors(record.branding ?? {}, field, `branding.${field}`),
            ),
          ),
      ),
    };
    return {
      ...record,
      fieldContributors,
      contributors: contributorsForFields(fieldContributors, Object.keys(fieldContributors)),
    };
  }

  const deepFreeze = <T>(value: T): T => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      for (const child of Object.values(value)) deepFreeze(child);
      Object.freeze(value);
    }
    return value;
  };

  const feed = { sourceId: "feed", name: "Feed Provider" };
  const nsi = { sourceId: "nsi", name: "Name Suggestion Index" };
  const wikidata = { sourceId: "wikidata", name: "Wikidata" };
  const commons = { sourceId: "commons", name: "Wikimedia Commons" };
  const extra = { sourceId: "extra", name: "Extra Source" };

  it("uses only the first field map returned by a changing catalogue getter", () => {
    const first = deepFreeze({ name: [nsi], qid: [wikidata], logoFile: [commons] });
    const other = deepFreeze({ name: [feed], qid: [feed], logoFile: [feed] });
    const brand = { name: "Brand", qid: "Q1", logoFile: "Brand.svg" };
    let reads = 0;
    const initial = gapFillBranding(undefined, {}, () => ({
      ...brand,
      get fieldContributors() {
        return ++reads === 1 ? first : other;
      },
    }));
    const cached = gapFillBranding(undefined, {}, () => ({ ...brand, fieldContributors: first }));
    for (const result of [initial, cached]) {
      expect(result?.fieldContributors).toEqual({
        name: [nsi],
        "catalogueLogo.qid": [wikidata],
        "catalogueLogo.file": [commons],
      });
      expect(result?.contributors).toEqual([nsi, wikidata, commons]);
    }
    expect(reads).toBe(1);
  });

  it("projects a frozen receipt with a cyclic publisher without caching it", () => {
    const receipt: typeof feed & { publisher?: { name: string } } = { ...feed };
    receipt.publisher = receipt;
    Object.freeze(receipt);
    const fieldContributors = Object.freeze({ name: Object.freeze([receipt]) });
    const result = gapFillBranding(undefined, {}, () => ({
      name: "Brand",
      qid: "Q1",
      fieldContributors,
    }));
    const projected = { ...feed, publisher: { name: feed.name } };
    expect(result?.fieldContributors?.name).toEqual([projected]);
    expect(result?.contributors).toEqual([projected]);
  });

  it.each(["inherited", "getter"])("rereads %s receipts on frozen field maps", (kind) => {
    const source = { name: deepFreeze([feed]) };
    const fields = Object.freeze(
      kind === "inherited"
        ? Object.create(source)
        : {
            get name() {
              return source.name;
            },
          },
    );
    const read = () =>
      gapFillBranding(undefined, {}, () => ({
        name: "Brand",
        qid: "Q1",
        fieldContributors: fields,
      }));
    expect(read()?.contributors).toEqual([feed]);
    source.name = deepFreeze([nsi]);
    expect(read()?.contributors).toEqual([nsi]);
  });

  it.each([false, true])(
    "captures an own __proto__ field with field-specific credits %s",
    (specific) => {
      const record = {
        ...JSON.parse('{"__proto__":"value"}'),
        contributors: [feed],
        fieldContributors: specific
          ? JSON.parse('{"__proto__":[{"sourceId":"nsi","name":"Name Suggestion Index"}]}')
          : undefined,
      };
      const wrapped = withBrandingContributors({
        ...record,
        branding: { name: "Brand", contributors: [extra] },
      });
      const filled = gapFillBranding(record, {}, () => ({ name: "Brand", qid: "Q1" }));
      for (const fields of [wrapped.fieldContributors, filled?.fieldContributors]) {
        expect(Object.getPrototypeOf(fields)).toBe(Object.prototype);
        expect(Object.getOwnPropertyDescriptor(fields, "__proto__")).toMatchObject({
          enumerable: true,
          value: [specific ? nsi : feed],
        });
      }
    },
  );

  it("matches the reference gapFillBranding across frozen, mutable, nested and edge cases", () => {
    const frozenFc = deepFreeze({
      name: snapshotContributors([nsi, wikidata]),
      qid: snapshotContributors([wikidata]),
      logoFile: snapshotContributors([commons]),
      "name.lang": snapshotContributors([extra]),
    });
    const frozenWithLogo: CataloguedInput = deepFreeze({
      qid: "Q100",
      name: "Frozen Chain",
      logoFile: "Frozen.svg",
      contributors: snapshotContributors([nsi, wikidata, commons]),
      fieldContributors: frozenFc,
    });
    const frozenNoLogo: CataloguedInput = deepFreeze({
      qid: "Q101",
      name: "Frozen Without Logo",
      contributors: snapshotContributors([nsi, wikidata]),
      fieldContributors: frozenFc,
    });
    const shallowFrozenFc = Object.freeze({
      name: [wikidata],
      qid: [wikidata],
      logoFile: [commons],
    });
    const mutableCatalogues: Array<CataloguedInput | undefined> = [
      undefined,
      frozenWithLogo,
      frozenWithLogo,
      frozenNoLogo,
      {
        qid: "Q102",
        name: "Shallow Frozen",
        logoFile: "Shallow.svg",
        fieldContributors: shallowFrozenFc,
      },
      { qid: "Q103", name: "Flat Credits", logoFile: "Flat.svg", contributors: [nsi, wikidata] },
      { qid: "Q104", name: "Flat No Logo", contributors: [nsi] },
      { qid: "Q105", name: "Empty Credits", logoFile: "Empty.svg" },
      {
        qid: "Q106",
        name: "Nested Dotted",
        logoFile: "Nested.svg",
        fieldContributors: {
          name: [wikidata],
          "name.alt": [nsi],
          qid: [wikidata],
          "qid.source": [extra],
          logoFile: [commons],
          "logoFile.hint": [extra],
        },
      },
    ];

    const inheritedExisting = Object.assign(Object.create({ inheritedKey: "ignored" }), {
      name: "Inherited Host",
      color: "#123456",
      contributors: [feed],
    }) as DataSourceBranding;

    const existingCases: Array<DataSourceBranding | undefined> = [
      undefined,
      {},
      { name: undefined, color: "#000000", contributors: [feed] },
      { name: "", color: undefined, contributors: [feed] },
      { name: "Feed Name", color: "#abcdef", contributors: [feed] },
      {
        name: undefined,
        color: "#112233",
        contributors: [feed],
        fieldContributors: { name: [feed], color: [extra], "color.source": [feed] },
      },
      {
        name: "Feed Owned",
        color: "#445566",
        fieldContributors: { name: [feed], color: [extra] },
      },
      inheritedExisting,
    ];

    for (const existing of existingCases) {
      for (const catalogued of mutableCatalogues) {
        const actual = gapFillBranding(existing, {}, () => catalogued);
        const expected = referenceGapFillBranding(existing, {}, () => catalogued);
        expect(actual).toEqual(expected);
        if (actual?.fieldContributors && expected?.fieldContributors) {
          expect(Object.keys(actual.fieldContributors)).toEqual(
            Object.keys(expected.fieldContributors),
          );
        }
      }
    }
  });

  it("matches the reference withBrandingContributors across all field-contributor combinations", () => {
    const inheritedRecord = Object.assign(Object.create({ inheritedProp: "ignored" }), {
      id: "inh-1",
      name: "Inherited Record",
      contributors: [feed],
      branding: {
        name: "Chain",
        catalogueLogo: { qid: "Q1", file: "Logo.svg" },
        contributors: [wikidata, commons],
        fieldContributors: {
          name: [wikidata],
          "catalogueLogo.qid": [wikidata],
          "catalogueLogo.file": [commons],
        },
      },
    });

    const records: Array<{
      id?: string;
      name?: string | null;
      summary?: string;
      tags?: string[];
      "branding.name"?: string;
      contributors?: BrandSummary["contributors"];
      fieldContributors?: BrandSummary["fieldContributors"];
      branding?: DataSourceBranding;
    }> = [
      { id: "no-branding", name: "Plain", contributors: [feed] },
      { id: "uncredited-branding", name: "Plain", contributors: [feed], branding: { name: "X" } },
      {
        id: "common-gap-filled",
        name: "Station",
        summary: undefined,
        tags: [],
        contributors: [feed],
        branding: gapFillBranding(undefined, {}, () => ({
          qid: "Q1",
          name: "Brand",
          logoFile: "Logo.svg",
          contributors: [nsi, wikidata, commons],
          fieldContributors: { name: [nsi], qid: [wikidata], logoFile: [commons] },
        })),
      },
      {
        id: "flat-both",
        name: null,
        summary: "",
        tags: [],
        contributors: [feed, extra],
        branding: { name: "Flat Brand", color: "#fff", contributors: [wikidata, feed] },
      },
      {
        id: "record-fc-and-branding-fc",
        name: "Detailed",
        summary: undefined,
        contributors: [feed],
        fieldContributors: {
          id: [feed],
          name: [extra],
          "name.local": [feed],
          summary: [],
        },
        branding: {
          name: "Chain",
          catalogueLogo: { qid: "Q2", file: "B.svg" },
          contributors: [nsi],
          fieldContributors: {
            name: [wikidata],
            "name.alias": [extra],
            "catalogueLogo.qid": [wikidata],
            "catalogueLogo.file": [commons],
          },
        },
      },
      {
        id: "branding-fc-only-empty-contributors",
        name: "FC Only",
        contributors: [feed],
        branding: {
          name: "Chain",
          fieldContributors: { name: [wikidata] },
        },
      },
      {
        id: "colliding-dotted-key",
        "branding.name": "Collision",
        contributors: [feed],
        branding: {
          name: "Brand Wins",
          contributors: [wikidata],
        },
      },
      {
        id: "empty-base-fields",
        contributors: [feed],
        branding: {
          name: "Only Branding",
          contributors: [wikidata],
        },
      },
      inheritedRecord,
    ];

    for (const record of records) {
      const actual = withBrandingContributors(record);
      const expected = referenceWithBrandingContributors(record);
      expect(actual).toEqual(expected);
      if (actual.fieldContributors && expected.fieldContributors) {
        expect(Object.keys(actual.fieldContributors)).toEqual(
          Object.keys(expected.fieldContributors),
        );
      }
    }
  });

  it("isolates returned arrays and objects from caller mutation", () => {
    const frozenFc = deepFreeze({
      name: snapshotContributors([nsi]),
      qid: snapshotContributors([wikidata]),
      logoFile: snapshotContributors([commons]),
    });
    const frozenBrand: CataloguedInput = deepFreeze({
      qid: "Q555",
      name: "Isolated Brand",
      logoFile: "Isolated.svg",
      contributors: snapshotContributors([nsi, wikidata, commons]),
      fieldContributors: frozenFc,
    });

    const first = gapFillBranding(undefined, undefined, () => frozenBrand);
    expect(first).toBeDefined();
    (first?.contributors as Array<{ sourceId: string; name: string }> | undefined)?.push(extra);
    (first?.fieldContributors?.name as Array<{ sourceId: string; name: string }> | undefined)?.push(
      extra,
    );

    const second = gapFillBranding(undefined, undefined, () => frozenBrand);
    expect(second?.contributors).toEqual([nsi, wikidata, commons]);
    expect(second?.fieldContributors?.name).toEqual([nsi]);

    const record: {
      id: string;
      name: string;
      contributors: BrandSummary["contributors"];
      fieldContributors?: BrandSummary["fieldContributors"];
      branding: DataSourceBranding | undefined;
    } = {
      id: "r1",
      name: "Site",
      contributors: [feed],
      branding: second,
    };
    const wrapped = withBrandingContributors(record);
    expect(wrapped.fieldContributors?.id).not.toBe(wrapped.fieldContributors?.name);
    (wrapped.fieldContributors?.id as Array<{ sourceId: string; name: string }> | undefined)?.push(
      extra,
    );
    expect(wrapped.fieldContributors?.name).toEqual([feed]);
    expect(wrapped.contributors).toEqual([feed, nsi, wikidata, commons]);
    expect(record.contributors).toEqual([feed]);
  });
});
