import escapeHtml from "escape-html";
import type { Attribution } from "../types/dataSource";
import {
  type AttributionDetail,
  type AttributionPresentation,
  parseAttributionHtml,
} from "./attribution";
import { needsChange, serializeAttributionDetail } from "./attribution-detail";
import { sanitizeAttributionHtml } from "./attribution-html";

/** Whole credited fragment, never a prefix of another publisher's name. */
function containsNoticeText(candidate: string, notice: string): boolean {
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
        // Older credits used this spaced delimiter. Keep name suffixes intact.
        tail.startsWith(" — "))
    )
      return true;
    start = candidate.indexOf(notice, start + 1);
  }
  return false;
}

type ParsedNotice = ReturnType<typeof parseAttributionHtml> & { html: string };

/** A projection owns its cache; no notice or mutable receipt survives the call. */
function noticeReader(): (html: string) => ParsedNotice {
  const parsed = new Map<string, ParsedNotice>();
  return (html) => {
    let notice = parsed.get(html);
    if (!notice) {
      notice = { html, ...parseAttributionHtml(html) };
      parsed.set(html, notice);
    }
    return notice;
  };
}

/**
 * Compare complete credited fragments and parsed notices: a linked
 * basemap notice can cover an overlay's plain copy of the same wording. Only
 * discard that copy if the retained notice preserves every link, including
 * its label and target. Equal link sets keep the first occurrence; distinct or
 * complementary licence/publisher links remain separate.
 */
export function dedupeAttributionHtml(items: string[]): string[] {
  return dedupeNotices(items.map(noticeReader()));
}

function dedupeNotices(notices: readonly ParsedNotice[]): string[] {
  type Notice = ParsedNotice;
  const seenHtml = new Set<string>();
  const unique: Notice[] = [];
  for (const notice of notices) {
    if (seenHtml.has(notice.html)) continue;
    seenHtml.add(notice.html);
    unique.push(notice);
  }
  const coversLinks = (candidate: Notice, original: Notice) =>
    original.links.every((link) =>
      candidate.links.some((other) => other.label === link.label && other.url === link.url),
    );
  return unique
    .filter(
      (notice, i) =>
        notice.html.length > 0 &&
        !unique.some((other, j) => {
          if (j === i) return false;
          if (notice.text === other.text) {
            return coversLinks(other, notice) && (!coversLinks(notice, other) || j < i);
          }
          return (
            containsNoticeText(other.text, notice.text) &&
            coversLinks(other, notice) &&
            (other.text.length > notice.text.length || j < i)
          );
        }),
    )
    .map(({ html }) => html);
}

export interface VisibleAttribution {
  html: string;
  logos: AttributionPresentation["logos"];
  prominence?: "normal";
}
export interface AttributionPresentationGroup {
  fullHtml: string[];
  details: AttributionDetail[];
  visible: VisibleAttribution[];
}

/** Keep the longer wording and every link, only when link spans are unambiguous. */
function mergeVisibleNotice(a: ParsedNotice, b: ParsedNotice): string | undefined {
  // Identical fragments already preserve every link and its exact position.
  // Reconstructing them would reject repeated labels in otherwise valid notices.
  if (a.html === b.html) return a.html;
  const text = containsNoticeText(a.text, b.text)
    ? a.text
    : containsNoticeText(b.text, a.text)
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
    .sort((a, b) => a.start - b.start);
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
}

type LicensingValue = NonNullable<Attribution["licensing"]>;
type BindingItem = LicensingValue["bindings"][number];
type DeclarationItem = NonNullable<LicensingValue["declarations"]>[number];
type LinkItem = NonNullable<AttributionDetail["links"]>[number];

interface DetailBucketEntry {
  detail: AttributionDetail;
  merged: boolean;
  bindings?: Map<string, BindingItem>;
  declarations?: Map<string, DeclarationItem>;
  links?: Map<string, LinkItem>;
  supplements?: Set<string>;
  seenLicensingKeys?: Set<string>;
}

const DEFAULT_DETAIL_LABELS = { modified: "data modified" } as const;

function createNeedsChangeCache(): (
  attribution: Attribution | undefined,
  licensingKey?: string,
) => boolean {
  const byLicensingRef = new Map<unknown, boolean>();
  const byLicensingKey = new Map<string, boolean>();
  return (attribution, knownLicensingKey) => {
    if (!attribution?.modified) return false;
    const licensing = attribution.licensing;
    const cachedRef = byLicensingRef.get(licensing);
    if (cachedRef !== undefined) return cachedRef;
    const key = knownLicensingKey ?? (licensing === undefined ? "" : JSON.stringify(licensing));
    const cachedKey = byLicensingKey.get(key);
    if (cachedKey !== undefined) {
      byLicensingRef.set(licensing, cachedKey);
      return cachedKey;
    }
    const value = needsChange(attribution);
    byLicensingRef.set(licensing, value);
    byLicensingKey.set(key, value);
    return value;
  };
}

function collectAddedItems<T>(
  existing: ReadonlyMap<string, T>,
  incoming: readonly T[] | undefined,
): Array<[string, T]> {
  if (!incoming?.length) return [];
  const added: Array<[string, T]> = [];
  const seen = incoming.length > 1 ? new Map<string, number>() : undefined;
  for (const item of incoming) {
    const key = JSON.stringify(item);
    if (existing.has(key)) continue;
    if (seen) {
      const idx = seen.get(key);
      if (idx !== undefined) {
        added[idx] = [key, item];
      } else {
        seen.set(key, added.length);
        added.push([key, item]);
      }
    } else {
      added.push([key, item]);
    }
  }
  return added;
}

function mergeAttributionDetailsWithCache(
  entries: readonly AttributionDetail[],
  checkNeedsChange: (attribution: Attribution | undefined, licensingKey?: string) => boolean,
  getBaseSerialized?: (detail: Attribution, labels: AttributionDetail["labels"]) => string,
): AttributionDetail[] {
  const groups = new Map<string, DetailBucketEntry[]>();
  for (const entry of entries) {
    const attr = entry.attribution;
    const licensingKey =
      attr === undefined ? "" : attr.licensing === undefined ? "" : JSON.stringify(attr.licensing);
    const change = checkNeedsChange(attr, licensingKey);
    let key: string;
    if (attr) {
      const { licensing: _licensing, ...identity } = attr;
      key = JSON.stringify([identity, change]);
    } else {
      key = JSON.stringify([entry.html, entry.links]);
    }
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = [];
      groups.set(key, bucket);
    }
    if (!attr) {
      if (!bucket.length) {
        bucket.push({
          detail: { ...structuredClone(entry), html: sanitizeAttributionHtml(entry.html) },
          merged: false,
        });
      }
      continue;
    }
    const previous = bucket.at(-1);
    if (previous?.detail.attribution) {
      const entrySupplements = entry.supplements ?? (entry.html ? [entry.html] : []);
      if (previous.merged && previous.seenLicensingKeys?.has(licensingKey)) {
        const prevLinks = previous.links as Map<string, LinkItem>;
        const prevSupplements = previous.supplements as Set<string>;
        if (entry.links?.length) {
          let linksChanged = false;
          for (const link of entry.links) {
            const linkKey = JSON.stringify(link);
            if (!prevLinks.has(linkKey)) {
              prevLinks.set(linkKey, structuredClone(link));
              linksChanged = true;
            }
          }
          if (linksChanged) previous.detail.links = [...prevLinks.values()];
        }
        if (entrySupplements.length) {
          let supplementsChanged = false;
          for (const supplement of entrySupplements) {
            if (!prevSupplements.has(supplement)) {
              prevSupplements.add(supplement);
              supplementsChanged = true;
            }
          }
          if (supplementsChanged) previous.detail.supplements = [...prevSupplements];
        }
        continue;
      }
      if (!previous.bindings) {
        const bindings = new Map<string, BindingItem>();
        for (const item of previous.detail.attribution.licensing?.bindings ?? []) {
          bindings.set(JSON.stringify(item), item);
        }
        const declarations = new Map<string, DeclarationItem>();
        for (const item of previous.detail.attribution.licensing?.declarations ?? []) {
          declarations.set(JSON.stringify(item), item);
        }
        const links = new Map<string, LinkItem>();
        for (const item of previous.detail.links ?? []) {
          links.set(JSON.stringify(item), item);
        }
        previous.bindings = bindings;
        previous.declarations = declarations;
        previous.links = links;
        previous.supplements = new Set<string>(previous.detail.supplements ?? []);
        previous.seenLicensingKeys = new Set<string>();
      }
      const prevBindings = previous.bindings;
      const prevDeclarations = previous.declarations as Map<string, DeclarationItem>;
      const prevLinks = previous.links as Map<string, LinkItem>;
      const prevSupplements = previous.supplements as Set<string>;
      const seenLicensingKeys = previous.seenLicensingKeys as Set<string>;
      const addedBindings = collectAddedItems(prevBindings, attr.licensing?.bindings);
      const addedDeclarations = collectAddedItems(prevDeclarations, attr.licensing?.declarations);
      const nextBindingCount = prevBindings.size + addedBindings.length;
      const nextDeclarationCount = prevDeclarations.size + addedDeclarations.length;
      if (nextBindingCount <= 64 && nextDeclarationCount <= 64) {
        const hasLicensing = nextBindingCount > 0 || nextDeclarationCount > 0;
        if (
          previous.merged &&
          addedBindings.length === 0 &&
          addedDeclarations.length === 0 &&
          (hasLicensing || previous.detail.attribution.licensing === attr.licensing)
        ) {
          if (hasLicensing) seenLicensingKeys.add(licensingKey);
          if (entry.links?.length) {
            let linksChanged = false;
            for (const link of entry.links) {
              const linkKey = JSON.stringify(link);
              if (!prevLinks.has(linkKey)) {
                prevLinks.set(linkKey, structuredClone(link));
                linksChanged = true;
              }
            }
            if (linksChanged) previous.detail.links = [...prevLinks.values()];
          }
          if (entrySupplements.length) {
            let supplementsChanged = false;
            for (const supplement of entrySupplements) {
              if (!prevSupplements.has(supplement)) {
                prevSupplements.add(supplement);
                supplementsChanged = true;
              }
            }
            if (supplementsChanged) previous.detail.supplements = [...prevSupplements];
          }
          continue;
        }
        const candidateBindings = addedBindings.length
          ? [...prevBindings.values(), ...addedBindings.map(([, item]) => item)]
          : [...prevBindings.values()];
        const candidateDeclarations = addedDeclarations.length
          ? [...prevDeclarations.values(), ...addedDeclarations.map(([, item]) => item)]
          : [...prevDeclarations.values()];
        const candidateUnion: Attribution = {
          ...previous.detail.attribution,
          licensing: hasLicensing
            ? {
                version: 1 as const,
                bindings: candidateBindings,
                declarations: candidateDeclarations,
              }
            : attr.licensing,
        };
        if (checkNeedsChange(candidateUnion) === change) {
          for (const [itemKey, item] of addedBindings) {
            prevBindings.set(itemKey, structuredClone(item));
          }
          for (const [itemKey, item] of addedDeclarations) {
            prevDeclarations.set(itemKey, structuredClone(item));
          }
          previous.detail.attribution = {
            ...previous.detail.attribution,
            licensing: hasLicensing
              ? {
                  version: 1 as const,
                  bindings: [...prevBindings.values()],
                  declarations: [...prevDeclarations.values()],
                }
              : structuredClone(attr.licensing),
          };
          if (hasLicensing) seenLicensingKeys.add(licensingKey);
          let linksChanged = !previous.merged;
          for (const link of entry.links ?? []) {
            const linkKey = JSON.stringify(link);
            if (!prevLinks.has(linkKey)) {
              prevLinks.set(linkKey, structuredClone(link));
              linksChanged = true;
            }
          }
          if (linksChanged) previous.detail.links = [...prevLinks.values()];
          let supplementsChanged = !previous.merged;
          for (const supplement of entrySupplements) {
            if (!prevSupplements.has(supplement)) {
              prevSupplements.add(supplement);
              supplementsChanged = true;
            }
          }
          if (supplementsChanged) previous.detail.supplements = [...prevSupplements];
          previous.merged = true;
          continue;
        }
      }
    }
    const copy = structuredClone(entry);
    if (!copy.supplements) copy.supplements = entry.html ? [entry.html] : [];
    bucket.push({ detail: copy, merged: false });
  }
  const output: AttributionDetail[] = [];
  for (const bucket of groups.values()) {
    for (const { detail } of bucket) {
      output.push(
        detail.attribution
          ? {
              ...detail,
              html:
                getBaseSerialized &&
                detail.supplements !== undefined &&
                detail.supplements.length === 0 &&
                !detail.links?.length
                  ? getBaseSerialized(detail.attribution, detail.labels)
                  : serializeAttributionDetail(
                      detail,
                      detail.labels ?? DEFAULT_DETAIL_LABELS,
                      "html",
                    ),
            }
          : detail,
      );
    }
  }
  return output;
}

/** Group a source's grants without flattening its distinct notices or source links. */
export function mergeAttributionDetails(
  entries: readonly AttributionDetail[],
): AttributionDetail[] {
  return mergeAttributionDetailsWithCache(entries, createNeedsChangeCache());
}

/** Deduplicate complete and permanent notices independently, keeping the stricter copy. */
export function projectAttributionPresentations(
  entries: readonly (AttributionPresentation & Pick<AttributionDetail, "labels">)[],
): AttributionPresentationGroup {
  const readNotice = noticeReader();
  const checkNeedsChange = createNeedsChangeCache();
  interface VisibleGroup {
    index: number;
    notice: ParsedNotice;
    modified: boolean;
    change: boolean;
    verifiedEpoch: number;
    logos: Set<AttributionPresentation["logos"][number]>;
    prominence?: "normal";
  }
  const groups: VisibleGroup[] = [];
  const exactGroups = new Map<string, VisibleGroup>();
  let mutationEpoch = 0;
  const exactKey = (modified: boolean, change: boolean, html: string) =>
    `${modified ? "1" : "0"}${change ? "1" : "0"}\0${html}`;
  const addMember = (group: VisibleGroup, entry: AttributionPresentation) => {
    for (const logo of entry.logos) group.logos.add(logo);
    if (entry.prominence === "normal") group.prominence = "normal";
  };

  for (const entry of entries) {
    if (!entry.visibleHtml) continue;
    const modified = Boolean(entry.detail?.modified);
    const change = checkNeedsChange(entry.detail);
    const key = exactKey(modified, change, entry.visibleHtml);
    const exact = exactGroups.get(key);
    if (exact && exact.verifiedEpoch === mutationEpoch) {
      addMember(exact, entry);
      continue;
    }
    const notice = readNotice(entry.visibleHtml);
    const limit = exact ? exact.index : groups.length;
    let merged = false;
    for (let i = 0; i < limit; i++) {
      const group = groups[i];
      if (!group || group.modified !== modified || group.change !== change) continue;
      const combined = mergeVisibleNotice(group.notice, notice);
      if (!combined) continue;
      const oldHtml = group.notice.html;
      if (combined !== oldHtml) {
        const oldKey = exactKey(group.modified, group.change, oldHtml);
        if (exactGroups.get(oldKey) === group) exactGroups.delete(oldKey);
        // Parse each distinct generated fragment once too, preserving HTML
        // normalization before its text and links participate in later merges.
        group.notice = readNotice(combined);
        mutationEpoch++;
        const newKey = exactKey(group.modified, group.change, group.notice.html);
        if (!exactGroups.has(newKey)) {
          group.verifiedEpoch = -1;
          exactGroups.set(newKey, group);
        }
      }
      addMember(group, entry);
      merged = true;
      break;
    }
    if (merged) continue;
    if (exact) {
      exact.verifiedEpoch = mutationEpoch;
      addMember(exact, entry);
      continue;
    }
    const group: VisibleGroup = {
      index: groups.length,
      notice,
      modified,
      change,
      verifiedEpoch: mutationEpoch,
      logos: new Set(entry.logos),
      ...(entry.prominence === "normal" ? { prominence: "normal" as const } : {}),
    };
    groups.push(group);
    exactGroups.set(key, group);
  }

  const serializedByRef = new Map<Attribution, Map<AttributionDetail["labels"], string>>();
  const serializedByKey = new Map<string, string>();
  const getBaseSerialized = (detail: Attribution, labels: AttributionDetail["labels"]) => {
    let byLabels = serializedByRef.get(detail);
    const cachedRef = byLabels?.get(labels);
    if (cachedRef !== undefined) return cachedRef;
    const effectiveLabels = labels ?? DEFAULT_DETAIL_LABELS;
    const cacheKey = JSON.stringify([detail, effectiveLabels]);
    let html = serializedByKey.get(cacheKey);
    if (html === undefined) {
      html = serializeAttributionDetail({ html: "", attribution: detail }, effectiveLabels, "html");
      serializedByKey.set(cacheKey, html);
    }
    if (!byLabels) {
      byLabels = new Map();
      serializedByRef.set(detail, byLabels);
    }
    byLabels.set(labels, html);
    return html;
  };

  const detailInputs: AttributionDetail[] = [];
  for (const entry of entries) {
    if (!entry.fullHtml) continue;
    if (entry.detail) {
      detailInputs.push({
        attribution: entry.detail,
        html: entry.fullHtml,
        // Generated output is rebuilt after merging. Hand-supplied HTML
        // may carry an independent credit even with a structured source.
        supplements:
          entry.fullHtml === getBaseSerialized(entry.detail, entry.labels) ? [] : [entry.fullHtml],
        labels: entry.labels,
      });
    } else {
      detailInputs.push({ html: entry.fullHtml });
    }
  }
  const details = mergeAttributionDetailsWithCache(
    detailInputs,
    checkNeedsChange,
    getBaseSerialized,
  );
  return {
    fullHtml: details.map((entry) => entry.html),
    details,
    visible: groups.map(({ notice, logos, prominence }) => ({
      html: notice.html,
      logos: [...logos],
      ...(prominence ? { prominence } : {}),
    })),
  };
}
