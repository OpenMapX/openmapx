import {
  fetchCommonsMetadata,
  fetchJson,
  type KnowledgeProvider,
  type KnowledgeResult,
  mediaWikiError,
  type PlaceFact,
} from "@openmapx/core";

const HEADERS = {
  Accept: "application/json",
};

// Wikidata API types (minimal)
type TimeValue = { time: string; precision: number };
type QuantityValue = { amount: string; unit?: string };
type EntityValue = { id: string };
type DataValue =
  | { type: "time"; value: TimeValue }
  | { type: "quantity"; value: QuantityValue }
  | { type: "wikibase-entityid"; value: EntityValue }
  | { type: string; value: unknown };

type Snak = { snaktype: string; datavalue?: DataValue };
type Claim = { mainsnak: Snak; rank: "preferred" | "normal" | "deprecated" };

type WdEntity = {
  descriptions?: Record<string, { value: string }>;
  claims?: Record<string, Claim[]>;
  sitelinks?: Record<string, { title: string }>;
};

// Property config: each entry describes one Wikidata property to extract
type PropConfig =
  | { id: string; label: string; type: "time" }
  | { id: string; label: string; type: "count" }
  | { id: string; label: string; type: "measurement" }
  | { id: string; label: string; type: "item" };

const PROPS: PropConfig[] = [
  // Dates
  { id: "P571", label: "Founded", type: "time" },
  { id: "P576", label: "Dissolved", type: "time" },
  { id: "P1619", label: "Opened", type: "time" },
  // Counts; a unit only names the thing counted
  { id: "P1082", label: "Population", type: "count" },
  { id: "P1083", label: "Capacity", type: "count" },
  { id: "P1128", label: "Employees", type: "count" },
  { id: "P2196", label: "Students enrolled", type: "count" },
  { id: "P6801", label: "Beds", type: "count" },
  // Measurements; without a unit the number says nothing
  { id: "P2046", label: "Area", type: "measurement" },
  { id: "P2044", label: "Elevation", type: "measurement" },
  { id: "P2048", label: "Height", type: "measurement" },
  { id: "P2043", label: "Length", type: "measurement" },
  // Items (resolved via a second batch call)
  { id: "P84", label: "Architect", type: "item" },
  { id: "P112", label: "Founder", type: "item" },
  { id: "P149", label: "Architectural style", type: "item" },
  { id: "P1435", label: "Heritage designation", type: "item" },
  { id: "P138", label: "Named after", type: "item" },
  { id: "P466", label: "Occupant", type: "item" },
];

// Helpers
/** Converts a Wikimedia Commons filename to a thumbnail URL. */

/** Returns the best (preferred > normal) non-deprecated claim for a property, or undefined. */
function bestClaim(claims: Record<string, Claim[]> | undefined, prop: string): Claim | undefined {
  const list = claims?.[prop];
  if (!list?.length) return undefined;
  return (
    list.find((c) => c.rank === "preferred" && c.mainsnak.snaktype === "value") ??
    list.find((c) => c.rank === "normal" && c.mainsnak.snaktype === "value")
  );
}

/** All non-deprecated claims for a property (for multi-value fields like architects). */
function activeClaims(claims: Record<string, Claim[]> | undefined, prop: string): Claim[] {
  return (claims?.[prop] ?? []).filter(
    (c) => c.rank !== "deprecated" && c.mainsnak.snaktype === "value",
  );
}

/** Years covered by the coarser Wikidata time precisions: millennium, century, decade. */
const PRECISION_YEARS: Record<number, number> = { 6: 1000, 7: 100, 8: 10 };
const YEAR_PRECISION = 9;

/**
 * The year of a Wikidata time such as "+1870-01-01T00:00:00Z", or the years it
 * may be in when only the decade, century or millennium is known. Undefined for
 * anything coarser.
 */
function formatTime({ time, precision }: TimeValue): string | undefined {
  const [, sign, digits] = time.match(/^([+-])(\d+)-/) ?? [];
  const year = Number(digits);
  if (!year) return undefined;
  const era = sign === "-" ? " BCE" : "";
  if (precision >= YEAR_PRECISION) return `${year}${era}`;
  const span = PRECISION_YEARS[precision];
  if (!span) return undefined;
  // The 1870s start in 1870, but the 19th century and the 2nd millennium start in 1801 and 1001.
  const first = span === 10 ? year - (year % 10) : Math.floor((year - 1) / span) * span + 1;
  const last = first + span - 1;
  return era ? `${last}–${first}${era}` : `${first}–${last}`;
}

const UNIT_LABELS: Record<string, string> = {
  Q174789: "mm",
  Q174728: "cm",
  Q200323: "dm",
  Q11573: "m",
  Q828224: "km",
  Q218593: "in",
  Q3710: "ft",
  Q482798: "yd",
  Q253276: "mi",
  Q93318: "nmi",
  Q25343: "m²",
  Q35852: "ha",
  Q712226: "km²",
  Q857027: "ft²",
  Q81292: "ac",
  Q232291: "mi²",
};

/** The text in the first of the languages that has one. */
function inFirstLanguage(
  texts: Record<string, { value: string }> | undefined,
  languages: readonly string[],
): string | undefined {
  return languages.map((code) => texts?.[code]?.value).find(Boolean);
}

/** Two decimals, or three significant digits where that shows more. */
function formatAmount({ amount }: QuantityValue, lang: string): string {
  return Number.parseFloat(amount).toLocaleString(lang, {
    maximumFractionDigits: 2,
    maximumSignificantDigits: 3,
    roundingPriority: "morePrecision",
  });
}

/** Undefined when the unit is missing or unknown: the bare number would mislead. */
function formatMeasurement(value: QuantityValue, lang: string): string | undefined {
  const unit = UNIT_LABELS[value.unit?.split("/").at(-1) ?? ""];
  return unit && `${formatAmount(value, lang)} ${unit}`;
}

export const wikidataSource: KnowledgeProvider = {
  name: "wikidata",
  cardPhotos: true,

  async lookup(osmTags, lang?, context?) {
    const qid = osmTags.wikidata;
    if (!qid) return null;

    const effectiveLang = lang ?? "en";
    // Many items have no text or article in a smaller language. "mul" holds
    // names that are the same in every language, such as an architect's.
    const wikis = [...new Set([effectiveLang, "en"])];
    const languages = [...wikis, "mul"];
    const url = new URL("https://www.wikidata.org/w/api.php");
    url.searchParams.set("action", "wbgetentities");
    url.searchParams.set("ids", qid);
    url.searchParams.set("props", "claims|descriptions|sitelinks");
    url.searchParams.set("languages", languages.join("|"));
    url.searchParams.set("sitefilter", wikis.map((code) => `${code}wiki`).join("|"));
    url.searchParams.set("format", "json");

    // Share identical Wikimedia JSON only within one full enrichment, and only
    // when this lookup is cancelled by the same signal as every other consumer.
    const scope =
      context?.cardPhoto || (context?.signal && context.signal !== context.jsonScope?.signal)
        ? undefined
        : context?.jsonScope;

    // A failed request rejects: the caller tells "Wikidata had nothing" from
    // "Wikidata could not be asked", and only caches the first for long.
    const data = await fetchJson<{ entities?: Record<string, WdEntity> }>(url.toString(), {
      headers: HEADERS,
      timeoutMs: 4000,
      signal: context?.signal,
    });
    const failure = mediaWikiError(data);
    if (failure && failure.code !== "no-such-entity") throw failure;
    const entity = data.entities?.[qid];
    if (!entity) return null;

    const result: KnowledgeResult = {};

    // Short Wikidata description (tagline for Overview tab)
    const desc = inFirstLanguage(entity.descriptions, languages);
    if (desc) {
      result.description = desc.charAt(0).toUpperCase() + desc.slice(1);
    }

    // External platform IDs: used downstream to build direct review links
    const EXTERNAL_ID_PROPS: Record<string, string> = {
      P3108: "yelp", // Yelp business ID
      P3134: "tripadvisor", // Tripadvisor location ID
      P3749: "google_maps", // Google Maps CID
      P2464: "foursquare", // Foursquare venue ID
      P2003: "instagram", // Instagram username
      P2013: "facebook", // Facebook page/profile ID
    };
    const externalIds: Record<string, string> = {};
    for (const [prop, key] of Object.entries(EXTERNAL_ID_PROPS)) {
      const claim = bestClaim(entity.claims, prop);
      if (claim?.mainsnak.datavalue?.type === "string") {
        externalIds[key] = claim.mainsnak.datavalue.value as string;
      }
    }
    if (Object.keys(externalIds).length > 0) result.externalIds = externalIds;

    // Structured facts
    const facts: PlaceFact[] = [];
    const itemsToResolve: { label: string; ids: string[] }[] = [];

    for (const prop of PROPS) {
      if (prop.type !== "item") {
        const data = bestClaim(entity.claims, prop.id)?.mainsnak.datavalue;
        let value: string | undefined;
        if (prop.type === "time") {
          if (data?.type === "time") value = formatTime(data.value as TimeValue);
        } else if (data?.type === "quantity") {
          const quantity = data.value as QuantityValue;
          value =
            prop.type === "count"
              ? formatAmount(quantity, effectiveLang)
              : formatMeasurement(quantity, effectiveLang);
        }
        if (value) facts.push({ label: prop.label, value });
      } else {
        const ids = activeClaims(entity.claims, prop.id)
          .map((c) => {
            const value = c.mainsnak.datavalue;
            return value?.type === "wikibase-entityid"
              ? (value.value as EntityValue).id
              : undefined;
          })
          .filter((id): id is string => id !== undefined);
        if (ids.length) itemsToResolve.push({ label: prop.label, ids });
      }
    }

    // These requests depend only on the entity; resolve them together while
    // retaining the synchronous-facts-first ordering and optional field fallbacks.
    await Promise.all([
      (async () => {
        if (context?.cardPhoto) return;
        // Wikipedia URL + extract (longer summary for Info tab)
        const wikiLang = wikis.find((code) => entity.sitelinks?.[`${code}wiki`]?.title);
        const wikiTitle = wikiLang && entity.sitelinks?.[`${wikiLang}wiki`]?.title;
        if (wikiTitle) {
          const encodedTitle = encodeURIComponent(wikiTitle.replace(/ /g, "_"));
          result.wikipediaUrl = `https://${wikiLang}.wikipedia.org/wiki/${encodedTitle}`;

          const summaryUrl = `https://${wikiLang}.wikipedia.org/api/rest_v1/page/summary/${encodedTitle}`;
          const wpData = scope
            ? await scope
                .getJson<{ extract?: string }>(summaryUrl, {
                  timeoutMs: 3000,
                  headers: { Accept: "application/json" },
                })
                .catch(() => null)
            : await fetchJson<{ extract?: string }>(summaryUrl, {
                timeoutMs: 3000,
                headers: { Accept: "application/json" },
                nullOnError: true,
              });
          if (wpData?.extract) {
            result.wikipediaExtract = wpData.extract;
            result.wikipediaExtractSource = ["knowledge-wikidata", "knowledge-wikipedia"];
          }
        }
      })(),
      (async () => {
        // Main image (P18): fetch rich metadata from Commons
        const p18 = bestClaim(entity.claims, "P18");
        if (p18?.mainsnak.datavalue?.type === "string") {
          const p18Filename = p18.mainsnak.datavalue.value as string;
          const metadata = context?.cardPhoto
            ? await fetchCommonsMetadata([p18Filename], { strict: true, signal: context.signal })
            : scope
              ? await fetchCommonsMetadata([p18Filename], { getJson: scope.getJson })
              : await fetchCommonsMetadata([p18Filename]);
          const richPhoto = metadata.get(p18Filename.replace(/_/g, " "));
          if (richPhoto) result.photos = [richPhoto];
        }
      })(),
      (async () => {
        if (context?.cardPhoto) return;
        // Batch-resolve item labels in a single extra API call
        if (itemsToResolve.length > 0) {
          const allIds = [...new Set(itemsToResolve.flatMap((i) => i.ids))];
          const labelUrl = new URL("https://www.wikidata.org/w/api.php");
          labelUrl.searchParams.set("action", "wbgetentities");
          labelUrl.searchParams.set("ids", allIds.join("|"));
          labelUrl.searchParams.set("props", "labels");
          labelUrl.searchParams.set("languages", languages.join("|"));
          labelUrl.searchParams.set("format", "json");

          const labelData = await fetchJson<{
            entities?: Record<string, { labels?: Record<string, { value: string }> }>;
          }>(labelUrl.toString(), {
            timeoutMs: 3000,
            headers: { Accept: "application/json" },
            nullOnError: true,
          });
          if (labelData) {
            for (const { label, ids } of itemsToResolve) {
              const resolved = ids
                .map((id) => inFirstLanguage(labelData.entities?.[id]?.labels, languages))
                .filter(Boolean) as string[];
              if (resolved.length) facts.push({ label, value: resolved.join(", ") });
            }
          }
        }
      })(),
    ]);

    if (facts.length) result.facts = facts;

    return Object.keys(result).length > 0 ? result : null;
  },
};
