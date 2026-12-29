import { isSafeAttributionUrl, type Licensing } from "@openmapx/mobility-core/licensing";
import escapeHtml from "escape-html";
import { parseHtmlFragment } from "#html-fragment";
import type { HtmlElement, HtmlNode } from "./html-tree";

export function safeExternalUrl(value: string | undefined, baseUrl?: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value, baseUrl);
    return isSafeAttributionUrl(url.href) ? (baseUrl ? url.href : value) : undefined;
  } catch {
    return undefined;
  }
}

function attributionNodes(html: string): HtmlNode[] {
  const { nodes, endsInsideTag } = parseHtmlFragment(html);
  // The HTML parser drops dangling tags. Keep malformed notices in full as
  // literal text, rather than silently losing their trailing source wording.
  return endsInsideTag ? [html] : nodes;
}

function hiddenSpan({ tagName, attributes }: HtmlElement): boolean {
  if (tagName !== "span") return false;
  return (
    attributes
      .get("style")
      ?.split(";")
      .some((declaration) => /^\s*display\s*:\s*none\s*(?:!important)?\s*$/i.test(declaration)) ??
    false
  );
}

/** Plain text and HTTP(S) links, never HTML suitable for insertion into a DOM. */
export function parseAttributionHtml(
  html: string,
  options: { linkBaseUrl?: string; omitHiddenSpans?: boolean } = {},
): { text: string; links: { label: string; url: string }[] } {
  const parts: string[] = [];
  const links: { label: string; url: string }[] = [];
  const pending: ({ node: HtmlNode } | { url: string; start: number })[] = attributionNodes(html)
    .reverse()
    .map((node) => ({ node }));
  for (let item = pending.pop(); item; item = pending.pop()) {
    if ("url" in item) {
      links.push({ label: parts.slice(item.start).join("").trim(), url: item.url });
      continue;
    }
    const { node } = item;
    if (typeof node === "string") {
      parts.push(node.replace(/\u00a0/g, " "));
      continue;
    }
    if (options.omitHiddenSpans && hiddenSpan(node)) continue;
    if (node.tagName === "a") {
      const url = safeExternalUrl(node.attributes.get("href"), options.linkBaseUrl);
      if (url) pending.push({ url, start: parts.length });
    }
    for (const child of [...node.children].reverse()) pending.push({ node: child });
  }
  return { text: parts.join("").trim(), links };
}

/**
 * Parse-and-rebuild manifest HTML with only HTTP(S) anchors and bare code tags.
 * Parsed text and attribute values are escaped; input never supplies tag syntax.
 */
export function sanitizeAttributionHtml(html: string, options: { urlLabel?: string } = {}): string {
  const out: string[] = [];
  const pending: ({ node: HtmlNode; linked: boolean } | { close: "</a>" | "</code>" })[] =
    attributionNodes(html)
      .reverse()
      .map((node) => ({ node, linked: false }));
  for (let item = pending.pop(); item; item = pending.pop()) {
    if ("close" in item) {
      out.push(item.close);
      continue;
    }
    const { node, linked } = item;
    if (typeof node === "string") {
      const text = node.replace(/\u00a0/g, " ");
      if (options.urlLabel && linked && /^https?:\/\/\S+$/.test(text.trim())) {
        out.push(escapeHtml(options.urlLabel));
      } else if (options.urlLabel && !linked) {
        // Link bare archive URLs instead of printing their transport spelling.
        const tokens = text.split(/(https?:\/\/[^\s<>]+)/g);
        out.push(
          tokens
            .map((token, index) => {
              // The split captures URLs at odd indices. Scan punctuation only once.
              if (index % 2 === 0) return escapeHtml(token);
              let end = token.length;
              while (end > 0 && ";,.".includes(token.charAt(end - 1))) end--;
              const url = safeExternalUrl(token.slice(0, end));
              return url
                ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(options.urlLabel ?? "")}</a>${escapeHtml(token.slice(end))}`
                : escapeHtml(token);
            })
            .join(""),
        );
      } else out.push(escapeHtml(text));
      continue;
    }
    if (node.tagName === "a") {
      const href = safeExternalUrl(node.attributes.get("href"));
      if (href) {
        out.push(`<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">`);
        pending.push({ close: "</a>" });
      }
    } else if (node.tagName === "code") {
      out.push("<code>");
      pending.push({ close: "</code>" });
    }
    for (const child of [...node.children].reverse())
      pending.push({ node: child, linked: node.tagName === "a" });
  }
  return out.join("");
}

/** Placeholders a catalogue leaves where its licence is yet to be filled in. */
const LICENCE_PLACEHOLDER =
  /^(?:todo|tbd|tba|n\/?a|-|\?+|licence not specified|license not specified)$/i;

/** Whether a grant names no licence: unknown, and without a licence name of its own. */
export function isUnstatedLicence(license: Licensing["bindings"][number]["license"]): boolean {
  return (
    license.kind === "unknown" &&
    (!license.raw?.trim() || LICENCE_PLACEHOLDER.test(license.raw.trim()))
  );
}

/** A static surface has no anchors. Print each distinct safe destination at its first link. */
export function staticAttributionText(html: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  const pending: ({ node: HtmlNode } | { destination: string; start: number })[] = attributionNodes(
    html,
  )
    .reverse()
    .map((node) => ({ node }));
  for (let item = pending.pop(); item; item = pending.pop()) {
    if ("destination" in item) {
      if (!seen.has(item.destination) && out.slice(item.start).join("") !== item.destination)
        out.push(" (" + item.destination + ")");
      seen.add(item.destination);
      continue;
    }
    const { node } = item;
    if (typeof node === "string") {
      out.push(node);
      continue;
    }
    if (node.tagName === "a") {
      const href = safeExternalUrl(node.attributes.get("href"));
      if (href) pending.push({ destination: href, start: out.length });
    }
    for (const child of [...node.children].reverse()) pending.push({ node: child });
  }
  return out.join("");
}
