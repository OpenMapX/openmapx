import { isSafeAttributionUrl, type Licensing } from "@openmapx/mobility-core/licensing";
import escapeHtml from "escape-html";
import { type DefaultTreeAdapterTypes, parseFragment } from "parse5";
export function safeExternalUrl(value: string | undefined, baseUrl?: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value, baseUrl);
    return isSafeAttributionUrl(url.href) ? (baseUrl ? url.href : value) : undefined;
  } catch {
    return undefined;
  }
}

type HtmlNode = DefaultTreeAdapterTypes.Node;

function attributionFragment(html: string): DefaultTreeAdapterTypes.DocumentFragment {
  let incompleteTag = false;
  const fragment = parseFragment(html, {
    onParseError: (error) => {
      if (error.code === "eof-in-tag") incompleteTag = true;
    },
  });
  // The HTML parser drops dangling tags. Keep malformed notices in full as
  // literal text, rather than silently losing their trailing source wording.
  return incompleteTag ? parseFragment(escapeHtml(html)) : fragment;
}

function children(node: HtmlNode): HtmlNode[] {
  if ("content" in node) return node.content.childNodes;
  return "childNodes" in node ? node.childNodes : [];
}

function hiddenSpan(node: HtmlNode): boolean {
  if (!("tagName" in node) || node.tagName !== "span") return false;
  const style = node.attrs.find((attr) => attr.name === "style")?.value;
  return (
    style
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
  const pending: ({ node: HtmlNode } | { url: string; start: number })[] = [
    { node: attributionFragment(html) },
  ];
  while (pending.length) {
    const item = pending.pop();
    if (!item) break;
    if ("url" in item) {
      links.push({ label: parts.slice(item.start).join("").trim(), url: item.url });
      continue;
    }
    const node = item.node;
    if (options.omitHiddenSpans && hiddenSpan(node)) continue;
    if ("value" in node) {
      parts.push(node.value.replace(/\u00a0/g, " "));
      continue;
    }
    if ("tagName" in node && node.tagName === "a") {
      const url = safeExternalUrl(
        node.attrs.find((attr) => attr.name === "href")?.value,
        options.linkBaseUrl,
      );
      if (url) pending.push({ url, start: parts.length });
    }
    const childNodes = children(node);
    for (const child of [...childNodes].reverse()) pending.push({ node: child });
  }
  return { text: parts.join("").trim(), links };
}

/**
 * Parse-and-rebuild manifest HTML with only HTTP(S) anchors and bare code tags.
 * Parsed text and attribute values are escaped; input never supplies tag syntax.
 */
export function sanitizeAttributionHtml(html: string, options: { urlLabel?: string } = {}): string {
  const out: string[] = [];
  const pending: (HtmlNode | "</a>" | "</code>")[] = [attributionFragment(html)];
  while (pending.length) {
    const node = pending.pop();
    if (!node) break;
    if (typeof node === "string") {
      out.push(node);
      continue;
    }
    if ("value" in node) {
      const text = node.value.replace(/\u00a0/g, " ");
      const parent = node.parentNode;
      const linked = parent && "tagName" in parent && parent.tagName === "a";
      if (options.urlLabel && linked && /^https?:\/\/\S+$/.test(text.trim())) {
        out.push(escapeHtml(options.urlLabel));
      } else if (options.urlLabel && !linked) {
        // Link bare archive URLs instead of printing their transport spelling.
        const tokens = text.split(/(https?:\/\/[^\s<>]+)/g);
        out.push(
          tokens
            .map((token) => {
              const match = token.match(/^(https?:\/\/.*?)([;,.]*)$/);
              const url = match && safeExternalUrl(match[1]);
              return url
                ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(options.urlLabel ?? "")}</a>${escapeHtml(match?.[2] ?? "")}`
                : escapeHtml(token);
            })
            .join(""),
        );
      } else out.push(escapeHtml(text));
      continue;
    }
    if ("tagName" in node && node.tagName === "a") {
      const href = safeExternalUrl(node.attrs.find((attr) => attr.name === "href")?.value);
      if (href) {
        out.push(`<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">`);
        pending.push("</a>");
      }
    } else if ("tagName" in node && node.tagName === "code") {
      out.push("<code>");
      pending.push("</code>");
    }
    const childNodes = children(node);
    for (const child of [...childNodes].reverse()) pending.push(child);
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
  const pending: (HtmlNode | { destination: string; start: number })[] = [
    attributionFragment(html),
  ];
  while (pending.length) {
    const node = pending.pop();
    if (!node) break;
    if ("destination" in node) {
      if (!seen.has(node.destination) && out.slice(node.start).join("") !== node.destination)
        out.push(" (" + node.destination + ")");
      seen.add(node.destination);
      continue;
    }
    if ("value" in node) {
      out.push(node.value);
      continue;
    }
    if ("tagName" in node && node.tagName === "a") {
      const href = safeExternalUrl(node.attrs.find((a) => a.name === "href")?.value);
      if (href) pending.push({ destination: href, start: out.length });
    }
    for (const child of [...children(node)].reverse()) pending.push(child);
  }
  return out.join("");
}
