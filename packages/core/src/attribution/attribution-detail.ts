import {
  type LicenseScope,
  licensingLinks,
  parseLicensing,
} from "@openmapx/mobility-core/licensing";
import escapeHtml from "escape-html";
import type { Attribution } from "../types/dataSource";
import { requiresChangeNotice } from "../utils/changeNotice";
import type { AttributionDetail, AttributionLabels } from "./attribution";
import {
  isUnstatedLicence,
  parseAttributionHtml,
  safeExternalUrl,
  sanitizeAttributionHtml,
  staticAttributionText,
} from "./attribution-html";

export interface AttributionDetailLabels extends AttributionLabels {
  terms?: string;
  termsOfUse?: string;
  varies?: string;
  retrieved?: string;
  source?: string;
  additionalSource?: string;
}
export interface AttributionDetailPart {
  kind:
    | "source"
    | "publisher"
    | "wording"
    | "grant"
    | "notice"
    | "condition"
    | "change"
    | "declaration"
    | "note"
    | "retrieval"
    | "link";
  /** Escaped inline text and sanitized anchors only. */
  html: string;
  scope?: LicenseScope;
  subject?: string;
  iso?: string;
}
export function needsChange(attribution: Attribution | undefined): boolean {
  return Boolean(attribution?.modified && requiresChangeNotice(attribution.licensing));
}
function link(text: string, href?: string) {
  const url = safeExternalUrl(href);
  return url
    ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>`
    : escapeHtml(text);
}

/** Keep an independent fragment distinct from the generated serialization of a receipt. */
export function attributionDetailParts(
  entry: AttributionDetail,
  labels: AttributionDetailLabels,
): AttributionDetailPart[] {
  const parts: AttributionDetailPart[] = [];
  const add = (part: AttributionDetailPart) => {
    if (part.html) parts.push(part);
  };
  const attr = entry.attribution;
  const readable = (html: string) => sanitizeAttributionHtml(html, { urlLabel: labels.source });
  if (attr) {
    const name = attr.name.replace(/^© /, "");
    const identity = (name !== attr.name ? "© " : "") + link(name, attr.url);
    const wording = attr.attributionText ? readable(attr.attributionText) : "";
    const original = parseAttributionHtml(wording);
    const represents = (text: string, url?: string) =>
      url
        ? original.links.some(
            (l) => l.url === url && (l.label === text || l.label === text.replace(/^© /, "")),
          )
        : original.text === text;
    const heading =
      wording &&
      represents(attr.name, attr.url) &&
      (original.text === attr.name || original.text === name);
    add({ kind: "source", html: heading ? wording : identity });
    if (
      attr.publisher &&
      !represents(attr.publisher.name, attr.publisher.url) &&
      (attr.publisher.name !== attr.name || attr.publisher.url !== attr.url)
    )
      add({ kind: "publisher", html: link(attr.publisher.name, attr.publisher.url) });
    if (wording && !heading && (original.text !== attr.name || original.links.length))
      add({ kind: "wording", html: wording });
    if (needsChange(attr)) add({ kind: "change", html: escapeHtml(labels.modified) });
    if (attr.notes) add({ kind: "note", html: escapeHtml(attr.notes) });
    const grants = parseLicensing(attr.licensing);
    if (grants) {
      const shown = licensingLinks(grants);
      for (const [index, binding] of shown.entries()) {
        const descriptor = grants.bindings[index]?.license;
        if (!descriptor) continue;
        const unstated = isUnstatedLicence(descriptor);
        const generic =
          descriptor.kind === "per-item" &&
          (!descriptor.raw ||
            descriptor.raw === "Per-item licence" ||
            descriptor.raw === "Determined by each contributing item or operator");
        const { scope, subject } = binding;
        const label = unstated
          ? binding.url
            ? (labels.terms ?? "Terms")
            : ""
          : generic
            ? (labels.varies ?? binding.label)
            : binding.label;
        const service = scope === "service" && binding.url && !unstated;
        const atoms = (binding.licenses ?? []).filter(
          (atom) => binding.licenses?.length !== 1 || atom.url !== binding.url,
        );
        const grant = service
          ? escapeHtml(label) + " · " + link(labels.termsOfUse ?? "Terms of use", binding.url)
          : link(label, binding.url);
        const html =
          grant +
          (atoms.length ? " [" + atoms.map((a) => link(a.label, a.url)).join(", ") + "]" : "");
        if (html || binding.notice || binding.conditions?.length)
          add({
            kind: "grant",
            scope,
            subject: html && subject !== label && subject !== attr.name ? subject : undefined,
            html: html || escapeHtml(subject),
          });
        if (binding.notice) add({ kind: "notice", scope, html: escapeHtml(binding.notice) });
        for (const condition of binding.conditions ?? [])
          add({ kind: "condition", scope, html: escapeHtml(condition) });
      }
      for (const declaration of grants.declarations ?? []) {
        const title = declaration.text || labels.termsOfUse || "Terms of use";
        const seen = parts.some((part) => {
          const parsed = parseAttributionHtml(part.html);
          return (
            (!declaration.text || parsed.text === declaration.text) &&
            (!declaration.url || parsed.links.some((l) => l.url === declaration.url))
          );
        });
        if (!seen) add({ kind: "declaration", html: link(title, declaration.url) });
      }
    }
    if (attr.retrievedAt)
      add({
        kind: "retrieval",
        html: escapeHtml((labels.retrieved ?? "Retrieved") + " " + attr.retrievedAt),
        iso: attr.retrievedAt,
      });
  }
  for (const html of entry.supplements ?? [entry.html]) {
    if (!html) continue;
    const extra = readable(html);
    if (parts.some((part) => part.html === extra)) continue;
    add({ kind: parts.length ? "wording" : "source", html: extra });
  }
  for (const item of entry.links ?? []) {
    const url = safeExternalUrl(item.url);
    if (!url) continue;
    if (
      parts.some((part) =>
        parseAttributionHtml(part.html).links.some((l) => l.url === url && l.label === item.label),
      )
    )
      continue;
    const title = /^https?:\/\//.test(item.label)
      ? (labels.additionalSource ?? item.label)
      : item.label;
    add({ kind: "link", html: link(title || url, url) });
  }
  return parts;
}

export function serializeAttributionDetail(
  entry: AttributionDetail,
  labels: AttributionDetailLabels,
  format: "html" | "text",
): string {
  const html = attributionDetailParts(entry, labels)
    .map((part) => (part.subject ? escapeHtml(part.subject) + ": " : "") + part.html)
    .join(" — ");
  return format === "text" ? staticAttributionText(html) : html;
}
