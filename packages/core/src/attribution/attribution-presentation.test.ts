import { licensingReferenceUrls, parseLicensing } from "@openmapx/mobility-core/licensing";
import { describe, expect, it, vi } from "vitest";
import * as attributionHtml from "./attribution";
import {
  dedupeAttributionHtml,
  mergeAttributionDetails,
  projectAttributionPresentations,
} from "./attribution-presentation";

describe("complete credited publisher fragments", () => {
  it.each([
    ["© City A", "© City AB"],
    ["© City A", "© City A County"],
    ["© City A", "© City A—West"],
    ["© City A", "© City A —West"],
  ])("does not hide %s as a prefix of %s", (first, second) => {
    const group = projectAttributionPresentations(
      [first, second].map((html) => ({ fullHtml: html, visibleHtml: html, logos: [] })),
    );
    expect(group.fullHtml).toHaveLength(2);
    expect(group.visible).toHaveLength(2);
  });
  it("still recognizes complete separate credits and licence-suffixed wording", () => {
    expect(dedupeAttributionHtml(["© A", "© A | © B"])).toEqual(["© A | © B"]);
    expect(
      projectAttributionPresentations(
        ["© A", "© A (ODbL-1.0)"].map((html) => ({ fullHtml: html, visibleHtml: html, logos: [] })),
      ).visible,
    ).toHaveLength(1);
  });
  it("keeps one complete receipt when the richer copy appends a publisher, retaining every distinct link", () => {
    const credit = '<a href="https://photo.example/file">Photo archive</a> (CC-BY-4.0)';
    const full = `${credit} — <a href="https://creator.example">Creator</a>`;
    expect(dedupeAttributionHtml([credit, full])).toEqual([full]);
    const other = '<a href="https://other.example/file">Photo archive</a> (CC-BY-4.0)';
    expect(dedupeAttributionHtml([other, full])).toEqual([other, full]);
  });
});

it("groups the same displayed source without losing distinct grants, notices or link targets", async () => {
  const { buildAttributionPresentation } = await import("./attribution");
  const group = projectAttributionPresentations([
    buildAttributionPresentation(
      {
        sourceId: "one",
        name: "Same source",
        url: "https://source.example/",
        licensing: {
          version: 1,
          bindings: [
            { scope: "data", subject: "Data", license: { kind: "spdx", expression: "CC-BY-4.0" } },
          ],
        },
      },
      "content",
    ),
    buildAttributionPresentation(
      {
        sourceId: "one",
        name: "Same source",
        url: "https://source.example/",
        licensing: {
          version: 1,
          bindings: [
            {
              scope: "software",
              subject: "Software",
              license: { kind: "spdx", expression: "MIT" },
            },
          ],
        },
      },
      "content",
    ),
    buildAttributionPresentation(
      {
        sourceId: "three",
        name: "Same source",
        url: "https://other.example/",
        attributionText: "Distinct notice",
      },
      "content",
    ),
  ]);
  expect(group.details).toHaveLength(2);
  expect(group.details[0]?.attribution?.licensing?.bindings).toHaveLength(2);
  expect(group.details[1]?.attribution?.url).toBe("https://other.example/");
  expect(group.details[1]?.attribution?.attributionText).toBe("Distinct notice");
});

it("retains every independent declaration URL when grouping credit-only source snapshots", () => {
  const entry = (url: string) => ({
    html: "Provider",
    attribution: {
      sourceId: "provider",
      name: "Provider",
      licensing: {
        version: 1 as const,
        bindings: [],
        declarations: [{ text: "Original terms", url }],
      },
    },
  });
  const [merged] = mergeAttributionDetails([
    entry("https://old.example/terms"),
    entry("https://new.example/terms"),
  ]);
  expect(merged?.attribution?.licensing?.declarations).toEqual([
    { text: "Original terms", url: "https://old.example/terms" },
    { text: "Original terms", url: "https://new.example/terms" },
  ]);
});

it.each(["bindings", "declarations"] as const)(
  "keeps large captured %s unions renderable without losing individual snapshots",
  (field) => {
    const entries = Array.from({ length: 65 }, (_, index) => ({
      html: "Provider",
      attribution: {
        sourceId: "provider",
        name: "Provider",
        licensing: {
          version: 1 as const,
          bindings:
            field === "bindings"
              ? [
                  {
                    scope: "data" as const,
                    subject: `Dataset ${index}`,
                    license: { kind: "spdx" as const, expression: "CC-BY-4.0" },
                  },
                ]
              : [],
          declarations: [
            {
              text: "Original terms",
              url: `https://provider.example/terms/${field === "bindings" ? "shared" : index}`,
            },
          ],
        },
      },
    }));
    const groups = mergeAttributionDetails(entries);
    expect(groups.length).toBeGreaterThan(1);
    expect(groups.every((group) => parseLicensing(group.attribution?.licensing))).toBe(true);
    expect(
      new Set(
        groups.flatMap((group) =>
          group.attribution?.licensing ? licensingReferenceUrls(group.attribution.licensing) : [],
        ),
      ).size,
    ).toBe(field === "bindings" ? 1 : 65);
    expect(groups.flatMap((group) => group.attribution?.licensing?.bindings ?? [])).toHaveLength(
      field === "bindings" ? 65 : 0,
    );
  },
);

it("deduplicates unstructured notices while preserving their links", () => {
  const entry = {
    html: "Captured provider notice",
    links: [{ label: "Provider", url: "https://provider.example/" }],
  };
  expect(mergeAttributionDetails([entry, structuredClone(entry)])).toEqual([entry]);
});

it("parses each distinct HTML input once when grouping 100 independent visible notices", () => {
  const parse = vi.spyOn(attributionHtml, "parseAttributionHtml");
  try {
    const entries = Array.from({ length: 100 }, (_, i) => ({
      fullHtml: `<a href="https://publisher.example/${i}">Publisher ${i}</a>`,
      visibleHtml: `<a href="https://publisher.example/${i}">Publisher ${i}</a>`,
      logos: [],
    }));
    const result = projectAttributionPresentations(entries);
    expect(result.visible).toHaveLength(100);
    expect(result.fullHtml).toHaveLength(100);
    expect(parse).toHaveBeenCalledTimes(100);
  } finally {
    parse.mockRestore();
  }
});

it("retains combined links through successive visible-notice merges", () => {
  const result = projectAttributionPresentations(
    [
      "© A",
      '<a href="https://a.example/">© A</a> (ODbL-1.0)',
      "© A (ODbL-1.0) | © B",
      '<a href="https://b.example/">© B</a>',
    ].map((html) => ({ fullHtml: html, visibleHtml: html, logos: [] })),
  );
  expect(result.visible).toHaveLength(1);
  expect(attributionHtml.parseAttributionHtml(result.visible[0]?.html ?? "")).toEqual({
    text: "© A (ODbL-1.0) | © B",
    links: [
      { label: "© A", url: "https://a.example/" },
      { label: "© B", url: "https://b.example/" },
    ],
  });
});

it("preserves HTML parser normalization between successive notice merges", () => {
  const entries = [
    "© A | © B",
    '<a href="https://a.example/?x=&#13;">© A</a>',
    '<a href="https://a.example/?x=&#13;">© A</a>',
    '<a href="https://b.example/">© B</a>',
  ].map((html) => ({ fullHtml: html, visibleHtml: html, logos: [] }));
  // Re-parsing the first merged fragment normalizes the raw carriage return
  // in its href to a line feed. The later original link is distinct.
  const result = projectAttributionPresentations(entries);
  expect(result.visible).toHaveLength(2);
  expect(attributionHtml.parseAttributionHtml(result.visible[0]?.html ?? "").links).toEqual([
    { label: "© A", url: "https://a.example/?x=\n" },
    { label: "© B", url: "https://b.example/" },
  ]);
});

const repeatedLabelNotice =
  '© <a href="https://www.maptiler.com/copyright/">MapTiler</a> (MapTiler material: Licence not specified; MapTiler access/account contract: <a href="https://www.maptiler.com/terms/cloud/">Licence not specified</a>)';

it("collapses identical notices with repeated link labels without reconstructing their HTML", () => {
  const entries = Array.from({ length: 10 }, () => ({
    fullHtml: repeatedLabelNotice,
    visibleHtml: repeatedLabelNotice,
    logos: [],
  }));
  const result = projectAttributionPresentations(entries);
  expect(result.visible).toEqual([{ html: repeatedLabelNotice, logos: [] }]);
  expect(result.fullHtml).toHaveLength(1);
  expect(attributionHtml.parseAttributionHtml(result.fullHtml[0] ?? "")).toEqual(
    attributionHtml.parseAttributionHtml(repeatedLabelNotice),
  );
});

it("keeps full notices and stricter branding when identical visible notices collapse", () => {
  const result = projectAttributionPresentations([
    {
      fullHtml: "Dataset A required notice",
      visibleHtml: repeatedLabelNotice,
      logos: ["maptiler"],
    },
    {
      fullHtml: "Dataset B required notice",
      visibleHtml: repeatedLabelNotice,
      logos: ["tdx", "maptiler"],
      prominence: "normal",
    },
  ]);
  expect(result.visible).toEqual([
    { html: repeatedLabelNotice, logos: ["maptiler", "tdx"], prominence: "normal" },
  ]);
  expect(result.fullHtml).toEqual(["Dataset A required notice", "Dataset B required notice"]);
  expect(result.details).toEqual([
    { html: "Dataset A required notice", attribution: undefined },
    { html: "Dataset B required notice", attribution: undefined },
  ]);
});

it("retains ambiguous repeated-label notices when their link targets differ", () => {
  const other = repeatedLabelNotice.replace(
    "https://www.maptiler.com/terms/cloud/",
    "https://publisher.example/other-terms",
  );
  const result = projectAttributionPresentations(
    [repeatedLabelNotice, other].map((html) => ({ fullHtml: html, visibleHtml: html, logos: [] })),
  );
  expect(result.visible).toHaveLength(2);
  expect(result.fullHtml).toEqual(
    [repeatedLabelNotice, other].map((html) => attributionHtml.sanitizeAttributionHtml(html)),
  );
});

describe("credits without an unstated licence", () => {
  const credit = (license: Record<string, unknown>) =>
    attributionHtml.buildRuntimeAttributionHtml({
      sourceId: "kvb",
      name: "Kölner Verkehrs-Betriebe AG",
      url: "https://kvb.koeln/",
      licensing: {
        version: 1,
        bindings: [{ scope: "data", subject: "KVB", license }],
      } as never,
    });

  it("names the source alone when its licence is unknown", () => {
    expect(credit({ kind: "unknown" })).toBe(
      '<a href="https://kvb.koeln/" target="_blank" rel="noopener noreferrer">Kölner Verkehrs-Betriebe AG</a>',
    );
  });

  it("treats a catalogue's placeholder as no licence", () => {
    expect(credit({ kind: "unknown", raw: "todo" })).not.toContain("todo");
  });

  it("keeps a licence the source names", () => {
    expect(credit({ kind: "spdx", expression: "CC-BY-4.0" })).toContain("CC-BY-4.0");
    expect(credit({ kind: "unknown", raw: "Proprietary" })).toContain("Proprietary");
  });
});

describe("source logo references", () => {
  const visibleCredit = (sourceId: string) => ({
    sourceId,
    name: "Acme",
    url: "https://acme.example/",
    licensing: {
      version: 1 as const,
      bindings: [
        {
          scope: "data" as const,
          subject: "Acme",
          license: { kind: "spdx" as const, expression: "CC-BY-4.0" },
          attribution: {
            placement: "visible" as const,
            surfaces: ["map" as const],
            basis: "provider-terms" as const,
            reviewedAt: "2026-10-14",
            evidenceUrls: ["https://acme.example/terms"],
            reason: "Visible linked name",
          },
        },
      ],
    },
  });
  const detailsOnlyCredit = (sourceId: string) => ({
    sourceId,
    name: "Acme",
    licensing: {
      version: 1 as const,
      bindings: [
        {
          scope: "software" as const,
          subject: "Engine",
          license: { kind: "spdx" as const, expression: "MIT" },
        },
      ],
    },
  });

  it("a visible credit names its source as a logo reference and a details-only credit does not", () => {
    expect(
      attributionHtml.buildAttributionPresentation(visibleCredit("acme-src"), "map").logos,
    ).toContain("source:acme-src");
    expect(
      attributionHtml.buildAttributionPresentation(detailsOnlyCredit("acme-src"), "map").logos,
    ).toEqual([]);
  });

  it("names the source on the path without licensing too", () => {
    expect(
      attributionHtml.buildAttributionPresentation(
        { sourceId: "plain-src", name: "Plain", url: "https://plain.example/" },
        "map",
      ).logos,
    ).toEqual(["source:plain-src"]);
  });
});

describe("differential parity and immutability for attribution presentation", () => {
  it("matches reference logic with zero mismatches across complex visible, detail and dedupe cases", async () => {
    const { needsChange, serializeAttributionDetail } = await import("./attribution-detail");
    const escapeHtml = (await import("escape-html")).default;
    const refContainsNoticeText = (candidate: string, notice: string): boolean => {
      if (!notice) return false;
      let start = candidate.indexOf(notice);
      while (start !== -1) {
        const before = candidate.slice(0, start).trimEnd();
        const tail = candidate.slice(start + notice.length);
        const after = tail.trimStart();
        if (
          (!before ||
            notice.startsWith("©") ||
            before.endsWith("©") ||
            before.endsWith("|") ||
            before.endsWith("·")) &&
          (!after ||
            after.startsWith("(") ||
            after.startsWith("|") ||
            after.startsWith("·") ||
            tail.startsWith(" \u2014 "))
        )
          return true;
        start = candidate.indexOf(notice, start + 1);
      }
      return false;
    };
    type RefNotice = ReturnType<typeof attributionHtml.parseAttributionHtml> & { html: string };
    const refMergeVisible = (a: RefNotice, b: RefNotice): string | undefined => {
      if (a.html === b.html) return a.html;
      const text = refContainsNoticeText(a.text, b.text)
        ? a.text
        : refContainsNoticeText(b.text, a.text)
          ? b.text
          : undefined;
      if (!text) return undefined;
      const links = new Map<string, string>();
      for (const link of [...a.links, ...b.links]) {
        if (!link.label || (links.has(link.label) && links.get(link.label) !== link.url))
          return undefined;
        links.set(link.label, link.url);
      }
      const spans = [...links]
        .map(([label, url]) => ({ label, url, start: text.indexOf(label) }))
        .sort((x, y) => x.start - y.start);
      let at = 0;
      const parts: string[] = [];
      for (const span of spans) {
        if (span.start < at || span.start < 0 || text.indexOf(span.label, span.start + 1) !== -1)
          return undefined;
        parts.push(escapeHtml(text.slice(at, span.start)));
        parts.push(
          `<a href="${escapeHtml(span.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(span.label)}</a>`,
        );
        at = span.start + span.label.length;
      }
      parts.push(escapeHtml(text.slice(at)));
      return parts.join("");
    };
    const refMergeDetails = (entries: readonly attributionHtml.AttributionDetail[]) => {
      const groups = new Map<string, attributionHtml.AttributionDetail[]>();
      const distinct = <T>(items: readonly T[]): T[] => [
        ...new Map(items.map((item) => [JSON.stringify(item), item])).values(),
      ];
      for (const entry of entries) {
        const attr = entry.attribution;
        const { licensing: _licensing, ...identity } = attr ?? {};
        const change = needsChange(attr);
        const key = JSON.stringify(attr ? [identity, change] : [entry.html, entry.links]);
        const bucket = groups.get(key) ?? [];
        groups.set(key, bucket);
        if (!attr) {
          if (!bucket.length)
            bucket.push({
              ...structuredClone(entry),
              html: attributionHtml.sanitizeAttributionHtml(entry.html),
            });
          continue;
        }
        const previous = bucket.at(-1);
        const copy = structuredClone(entry);
        copy.supplements = entry.supplements ?? (entry.html ? [entry.html] : []);
        if (previous?.attribution) {
          const bindings = distinct([
            ...(previous.attribution.licensing?.bindings ?? []),
            ...(attr.licensing?.bindings ?? []),
          ]);
          const declarations = distinct([
            ...(previous.attribution.licensing?.declarations ?? []),
            ...(attr.licensing?.declarations ?? []),
          ]);
          const union = {
            ...attr,
            licensing:
              bindings.length || declarations.length
                ? { version: 1 as const, bindings, declarations }
                : attr.licensing,
          };
          if (bindings.length <= 64 && declarations.length <= 64 && needsChange(union) === change) {
            previous.attribution = structuredClone(union);
            previous.links = distinct([...(previous.links ?? []), ...(entry.links ?? [])]);
            previous.supplements = distinct([...(previous.supplements ?? []), ...copy.supplements]);
            continue;
          }
        }
        bucket.push(copy);
      }
      return [...groups.values()].flat().map((entry) =>
        entry.attribution
          ? {
              ...entry,
              html: serializeAttributionDetail(
                entry,
                entry.labels ?? { modified: "data modified" },
                "html",
              ),
            }
          : entry,
      );
    };
    const refProject = (
      entries: readonly (attributionHtml.AttributionPresentation &
        Pick<attributionHtml.AttributionDetail, "labels">)[],
    ) => {
      const groups: { notice: RefNotice; members: attributionHtml.AttributionPresentation[] }[] =
        [];
      for (const entry of entries) {
        if (!entry.visibleHtml) continue;
        const notice = {
          html: entry.visibleHtml,
          ...attributionHtml.parseAttributionHtml(entry.visibleHtml),
        };
        let merged = false;
        for (const group of groups) {
          if (
            group.members.some(
              (member) =>
                Boolean(member.detail?.modified) !== Boolean(entry.detail?.modified) ||
                needsChange(member.detail) !== needsChange(entry.detail),
            )
          )
            continue;
          const combined = refMergeVisible(group.notice, notice);
          if (!combined) continue;
          group.notice = { html: combined, ...attributionHtml.parseAttributionHtml(combined) };
          group.members.push(entry);
          merged = true;
          break;
        }
        if (!merged) groups.push({ notice, members: [entry] });
      }
      const details = refMergeDetails(
        entries
          .filter((entry) => entry.fullHtml)
          .map((entry) =>
            entry.detail
              ? {
                  attribution: entry.detail,
                  html: entry.fullHtml,
                  supplements:
                    entry.fullHtml ===
                    serializeAttributionDetail(
                      { html: "", attribution: entry.detail },
                      entry.labels ?? { modified: "data modified" },
                      "html",
                    )
                      ? []
                      : [entry.fullHtml],
                  labels: entry.labels,
                }
              : { html: entry.fullHtml },
          ),
      );
      return {
        fullHtml: details.map((entry) => entry.html),
        details,
        visible: groups.map(({ notice, members }) => ({
          html: notice.html,
          logos: [...new Set(members.flatMap((entry) => entry.logos))],
          ...(members.some((entry) => entry.prominence === "normal")
            ? { prominence: "normal" as const }
            : {}),
        })),
      };
    };

    // Include tricky mutation-epoch case where group 0 grows from "© A" to "© A | © B"
    // after group 1 ("© B") was created, so a later "© B" must merge into group 0.
    const presentations: Array<
      attributionHtml.AttributionPresentation & Pick<attributionHtml.AttributionDetail, "labels">
    > = [
      { fullHtml: "© A", visibleHtml: "© A", logos: ["source:a"] },
      { fullHtml: "© B", visibleHtml: "© B", logos: ["source:b"] },
      { fullHtml: "© A | © B", visibleHtml: "© A | © B", logos: ["source:ab"] },
      { fullHtml: "© B", visibleHtml: "© B", logos: ["source:b2"], prominence: "normal" },
      { fullHtml: "© B", visibleHtml: "© B", logos: ["source:b3"] },
      attributionHtml.buildAttributionPresentation(
        {
          sourceId: "osm",
          name: "OpenStreetMap",
          url: "https://www.openstreetmap.org/copyright",
          modified: true,
          licensing: {
            version: 1,
            bindings: [
              {
                scope: "data",
                subject: "Map",
                license: { kind: "spdx", expression: "ODbL-1.0" },
              },
            ],
          },
        },
        "map",
      ),
      attributionHtml.buildAttributionPresentation(
        {
          sourceId: "osm",
          name: "OpenStreetMap",
          url: "https://www.openstreetmap.org/copyright",
          modified: true,
          licensing: {
            version: 1,
            bindings: [
              {
                scope: "data",
                subject: "Roads",
                license: { kind: "spdx", expression: "CC-BY-4.0" },
              },
            ],
            declarations: [{ text: "OSM terms", url: "https://www.openstreetmap.org/copyright" }],
          },
        },
        "map",
      ),
      attributionHtml.buildAttributionPresentation(
        {
          sourceId: "osm",
          name: "OpenStreetMap",
          url: "https://www.openstreetmap.org/copyright",
          modified: true,
          licensing: {
            version: 1,
            bindings: [
              {
                scope: "data",
                subject: "Roads",
                license: { kind: "spdx", expression: "CC-BY-4.0" },
              },
            ],
            declarations: [{ text: "OSM terms", url: "https://www.openstreetmap.org/copyright" }],
          },
        },
        "map",
      ),
      {
        detail: {
          sourceId: "hand",
          name: "Hand",
          url: "https://hand.example/",
        },
        fullHtml: "Custom hand-supplied credit",
        visibleHtml: "Custom hand-supplied credit",
        logos: ["source:hand"],
        labels: { modified: "edited" },
      },
      {
        detail: {
          sourceId: "hand",
          name: "Hand",
          url: "https://hand.example/",
        },
        fullHtml: "Custom hand-supplied credit 2",
        visibleHtml: "Custom hand-supplied credit",
        logos: ["source:hand"],
        labels: { modified: "edited" },
      },
    ];

    expect(projectAttributionPresentations(presentations)).toEqual(refProject(presentations));

    const detailInputs: attributionHtml.AttributionDetail[] = [
      {
        html: "Provider",
        links: [
          { label: "Home", url: "https://p.example/" },
          { label: "Home", url: "https://p.example/" },
        ],
        supplements: ["Extra 1", "Extra 1"],
        attribution: {
          sourceId: "p",
          name: "Provider",
          licensing: {
            version: 1,
            bindings: [
              { scope: "data", subject: "A", license: { kind: "spdx", expression: "CC-BY-4.0" } },
            ],
          },
        },
      },
      {
        html: "Provider",
        links: [{ label: "Docs", url: "https://p.example/docs" }],
        supplements: ["Extra 2"],
        attribution: {
          sourceId: "p",
          name: "Provider",
          licensing: {
            version: 1,
            bindings: [
              { scope: "data", subject: "A", license: { kind: "spdx", expression: "CC-BY-4.0" } },
              { scope: "data", subject: "B", license: { kind: "spdx", expression: "CC-BY-4.0" } },
            ],
            declarations: [{ text: "Terms", url: "https://p.example/terms" }],
          },
        },
      },
      {
        html: "Provider",
        attribution: {
          sourceId: "p",
          name: "Provider",
          licensing: {
            version: 1,
            bindings: [
              { scope: "data", subject: "A", license: { kind: "spdx", expression: "CC-BY-4.0" } },
            ],
          },
        },
      },
      {
        html: "Solo",
        attribution: {
          sourceId: "solo",
          name: "Solo",
        },
      },
    ];
    expect(mergeAttributionDetails(detailInputs)).toEqual(refMergeDetails(detailInputs));

    const dedupeInputs = [
      "",
      "   ",
      "© A",
      "© A",
      '<a href="https://a.example/">© A</a>',
      '<a href="https://a.example/">© A</a> | © B',
      "© A",
      '<a href="https://a.example/">© A</a> | © B',
    ];
    expect(dedupeAttributionHtml(dedupeInputs)).toEqual([
      '<a href="https://a.example/">© A</a> | © B',
    ]);
  });

  it("never aliases caller-owned arrays or objects in merged attribution details", () => {
    const binding1 = {
      scope: "data" as const,
      subject: "Original A",
      license: { kind: "spdx" as const, expression: "CC-BY-4.0" },
    };
    const binding2 = {
      scope: "data" as const,
      subject: "Original B",
      license: { kind: "spdx" as const, expression: "CC-BY-4.0" },
    };
    const decl2 = { text: "Original terms", url: "https://example.test/terms" };
    const link2 = { label: "Original link", url: "https://example.test/link" };
    const entries: attributionHtml.AttributionDetail[] = [
      {
        html: "Provider",
        attribution: {
          sourceId: "p",
          name: "Provider",
          licensing: { version: 1, bindings: [binding1] },
        },
      },
      {
        html: "Provider",
        links: [link2],
        supplements: ["Supp 2"],
        attribution: {
          sourceId: "p",
          name: "Provider",
          licensing: { version: 1, bindings: [binding2], declarations: [decl2] },
        },
      },
    ];
    const [merged] = mergeAttributionDetails(entries);
    binding1.subject = "Mutated A";
    binding2.subject = "Mutated B";
    decl2.text = "Mutated terms";
    link2.label = "Mutated link";
    expect(merged?.attribution?.licensing?.bindings.map((b) => b.subject)).toEqual([
      "Original A",
      "Original B",
    ]);
    expect(merged?.attribution?.licensing?.declarations?.[0]?.text).toBe("Original terms");
    expect(merged?.links?.[0]?.label).toBe("Original link");
  });
});
