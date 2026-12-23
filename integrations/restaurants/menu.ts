import { deliveryProviderIdForHost, safeFetchText, toHttpUrl } from "@openmapx/core/server";
import type { Logger } from "@openmapx/integration-framework";

/** How a menu URL was discovered. */
export type MenuSource = "jsonld" | "heuristic" | "pdf";

export interface MenuResult {
  menuUrl: string;
  source: MenuSource;
  format: "html" | "pdf";
}

export interface RestaurantLinksResult {
  menu: MenuResult | null;
  orderUrl: string | null;
  providerOrderUrls: string[];
  /** Set when the website could not be read, so nothing is known about its links. */
  unreachable?: true;
}

const FETCH_TIMEOUT_MS = 8000;
const MAX_BYTES = 800_000;
/** Links read from one homepage; the rest of a page with more is ignored. */
const MAX_ANCHORS = 2_000;
const USER_AGENT = "Open-MapXBot/1.0 (restaurant menu-link finder)";

/**
 * Menu-link keywords across the languages OpenMapX is most likely to encounter.
 * Matched against anchor text as whole words (see `containsWord`).
 */
const MENU_TEXT_KEYWORDS = [
  "menu",
  "menus",
  "menü",
  "menu card",
  "speisekarte",
  "speisen",
  "getränkekarte",
  "karte",
  "carte",
  "la carte",
  "carta",
  "menù",
  "menukaart",
  "kaart",
  "jadłospis",
  "jadlospis",
  "meny",
  "ruokalista",
  "jelovnik",
  "jídelní lístek",
  "jidelni listek",
  "ementa",
  "matseðill",
  "our food",
  "our menu",
  "food menu",
  "view menu",
  "see menu",
  "drinks",
];

/** Path tokens that strongly indicate a menu page. */
const MENU_PATH_TOKENS = [
  "menu",
  "menus",
  "speisekarte",
  "speisen",
  "getraenkekarte",
  "getrankekarte",
  "karte",
  "carte",
  "carta",
  "our-food",
  "our-menu",
  "food",
  "jadlospis",
  "ementa",
];

const ORDER_TEXT_KEYWORDS = [
  "order online",
  "order now",
  "order food",
  "bestellen",
  "jetzt bestellen",
  "online bestellen",
  "lieferung bestellen",
];
const ORDER_PATH_TOKENS = ["order", "ordering", "bestellen", "bestellung", "delivery"];
/** Provider storefronts are hand-off targets, never first-party sites to crawl. */
export function isDeliveryProviderWebsite(input: string): boolean {
  const normalized = normalizeWebsite(input);
  if (!normalized) return false;
  return deliveryProviderIdForHost(new URL(normalized).hostname) !== null;
}

/** Common named HTML entities that appear inside menu-link anchor text. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  auml: "ä",
  ouml: "ö",
  uuml: "ü",
  szlig: "ß",
  agrave: "à",
  aacute: "á",
  acirc: "â",
  atilde: "ã",
  aring: "å",
  aelig: "æ",
  ccedil: "ç",
  egrave: "è",
  eacute: "é",
  ecirc: "ê",
  euml: "ë",
  igrave: "ì",
  iacute: "í",
  icirc: "î",
  iuml: "ï",
  ntilde: "ñ",
  ograve: "ò",
  oacute: "ó",
  ocirc: "ô",
  otilde: "õ",
  oslash: "ø",
  ugrave: "ù",
  uacute: "ú",
  ucirc: "û",
  yacute: "ý",
};

/** `String.fromCodePoint` for valid Unicode scalars only; null otherwise. */
function safeCodePoint(n: number): string | null {
  return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : null;
}

/** Decode numeric (`&#252;`, `&#xfc;`) and the common named HTML entities. */
function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => safeCodePoint(Number.parseInt(hex, 16)) ?? m)
    .replace(/&#(\d+);/g, (m, dec) => safeCodePoint(Number.parseInt(dec, 10)) ?? m)
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^<>]*>/g, " "))
    .replace(/&[a-z]+;/gi, " ") // drop any leftover unknown entities
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The start tag and content of every `<name>` element. The pages come from
 * arbitrary websites, so each part of one is scanned a fixed number of times:
 * a single regex over tag, content and end tag would read on to the end of the
 * page again for every element left open.
 */
function* elements(
  html: string,
  name: "a" | "script",
): Generator<{ startTag: string; content: string }> {
  const start = new RegExp(`<${name}(?=[\\s/>])`, "gi");
  // Links cannot nest, so the next one also ends a link that was left open.
  const end = name === "a" ? /<\/?a(?=[\s/>])/gi : /<\/script(?=[\s/>])/gi;
  for (let open = start.exec(html); open; open = start.exec(html)) {
    const tagEnd = html.indexOf(">", open.index);
    if (tagEnd === -1) return;
    end.lastIndex = tagEnd + 1;
    const contentEnd = end.exec(html)?.index ?? html.length;
    yield {
      startTag: html.slice(open.index, tagEnd + 1),
      content: html.slice(tagEnd + 1, contentEnd),
    };
    start.lastIndex = contentEnd;
  }
}

/** The page's links with their text in lower case. */
function* anchors(html: string): Generator<{ href: string; text: string }> {
  let read = 0;
  for (const { startTag, content } of elements(html, "a")) {
    if (++read > MAX_ANCHORS) return;
    const href = /[\s"']href\s*=\s*["']([^"']+)["']/i.exec(startTag)?.[1]?.trim();
    if (href) yield { href, text: stripTags(content).toLowerCase() };
  }
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * True when `token` appears in `haystack` as a whole word/phrase — bounded by a
 * non-alphanumeric character or a string edge on both sides. Prevents short
 * tokens ("food", "karte") from substring-matching inside larger words
 * ("seafood", "Eintrittskarten").
 */
function containsWord(haystack: string, token: string): boolean {
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(token, from);
    if (idx === -1) return false;
    const before = haystack[idx - 1];
    const after = haystack[idx + token.length];
    if (
      (before === undefined || !WORD_CHAR.test(before)) &&
      (after === undefined || !WORD_CHAR.test(after))
    ) {
      return true;
    }
    from = idx + 1;
  }
}

/**
 * Normalise to a fetchable absolute http(s) URL (adds `https://` when the OSM
 * `website` tag omits a scheme). Returns null for unusable / non-http input.
 *
 * No host allow/deny logic lives here: the pinned text transport validates and
 * resolves every redirect hop immediately before opening its socket.
 */
export function normalizeWebsite(input: string): string | null {
  return toHttpUrl(input);
}

function isPdf(path: string): boolean {
  return path.toLowerCase().replace(/\?.*/s, "").endsWith(".pdf");
}

async function fetchText(url: string, log: Logger, signal?: AbortSignal): Promise<string | null> {
  try {
    return await safeFetchText(url, {
      acceptedContentTypeSubstrings: ["html", "text"],
      allowPrivateHosts: [],
      headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml" },
      maxBytes: MAX_BYTES,
      signal,
      timeoutMs: FETCH_TIMEOUT_MS,
      truncate: true,
    });
  } catch (err) {
    log.debug?.(`[restaurants] fetch failed ${url}: ${(err as Error).message}`);
    return null;
  }
}

/**
 * Minimal, good-faith robots.txt check: bail only when the global `User-agent: *`
 * group disallows the site root (`Disallow: /`). We never crawl beyond the
 * homepage, so this is the only directive that should stop us.
 */
async function rootCrawlAllowed(
  origin: string,
  log: Logger,
  signal?: AbortSignal,
): Promise<boolean> {
  const txt = await fetchText(`${origin}/robots.txt`, log, signal);
  if (!txt) return true; // no robots.txt ⇒ allowed
  const lines = txt.split(/\r\n|\r|\n/).map((l) => (l.split("#", 1)[0] ?? "").trim());
  let groupHasStar = false;
  let sawRuleInGroup = false;
  let starDisallowAll = false;
  for (const line of lines) {
    const [rawKey, ...rest] = line.split(":");
    if (!rawKey || rest.length === 0) continue;
    const key = rawKey.trim().toLowerCase();
    const value = rest.join(":").trim();
    if (key === "user-agent") {
      // Consecutive User-agent lines share one group (RFC 9309); a User-agent
      // line that follows a rule starts a NEW group, so only reset there —
      // otherwise `User-agent: *` followed by another agent then `Disallow: /`
      // would lose the `*` disallow.
      if (sawRuleInGroup) {
        groupHasStar = false;
        sawRuleInGroup = false;
      }
      if (value === "*") groupHasStar = true;
    } else if (key === "disallow" || key === "allow") {
      sawRuleInGroup = true;
      if (key === "disallow" && groupHasStar && value === "/") starDisallowAll = true;
    }
  }
  return !starDisallowAll;
}

interface JsonLdNode {
  "@type"?: string | string[];
  hasMenu?: unknown;
  menu?: unknown;
  "@graph"?: unknown;
  [k: string]: unknown;
}

function asUrl(value: unknown, base: string): string | null {
  if (typeof value === "string") {
    try {
      const u = new URL(value, base);
      return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
    } catch {
      return null;
    }
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.url === "string") return asUrl(obj.url, base);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const u = asUrl(item, base);
      if (u) return u;
    }
  }
  return null;
}

/**
 * Recursively collect every object node in a parsed JSON-LD value, so a
 * Restaurant nested under a property (e.g. `mainEntity`) — not just top-level
 * entries or `@graph` members — is inspected for `hasMenu`/`menu`. Depth-capped
 * to avoid pathological documents.
 */
function collectJsonLdNodes(value: unknown, out: JsonLdNode[], depth = 0): void {
  if (depth > 6 || !value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectJsonLdNodes(item, out, depth + 1);
    return;
  }
  out.push(value as JsonLdNode);
  for (const v of Object.values(value)) {
    if (v && typeof v === "object") collectJsonLdNodes(v, out, depth + 1);
  }
}

/** Resolve a menu URL from embedded schema.org JSON-LD (`hasMenu` / `menu`). */
function fromJsonLd(html: string, base: string): MenuResult | null {
  const nodes: JsonLdNode[] = [];
  for (const { startTag, content } of elements(html, "script")) {
    if (!startTag.toLowerCase().includes("application/ld+json")) continue;
    try {
      collectJsonLdNodes(JSON.parse(content.trim()), nodes);
    } catch {
      // Ignore malformed JSON-LD blocks.
    }
  }
  for (const node of nodes) {
    const menuValue = node.hasMenu ?? node.menu;
    if (menuValue === undefined) continue;
    const url = asUrl(menuValue, base);
    if (url) {
      return {
        menuUrl: url,
        source: "jsonld",
        format: isPdf(new URL(url).pathname) ? "pdf" : "html",
      };
    }
  }
  return null;
}

/** Resolve a menu URL by scoring the page's anchor links. */
function fromHeuristics(html: string, base: string): MenuResult | null {
  const baseHost = (() => {
    try {
      return new URL(base).host;
    } catch {
      return "";
    }
  })();
  let best: { url: string; score: number; pdf: boolean } | null = null;

  for (const { href, text } of anchors(html)) {
    // Skip non-navigational hrefs, but keep non-empty same-page fragments
    // (`#menu`, `#speisekarte`, …) — restaurants often link the menu section in
    // the nav bar via a fragment rather than a separate page.
    if (href === "#" || /^(mailto:|tel:|javascript:)/i.test(href)) continue;
    let url: URL;
    try {
      url = new URL(href, base);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;

    const path = url.pathname.toLowerCase();
    // Include the fragment so a same-page `#menu` anchor counts as a path match.
    const pathOrHash = `${path}${url.hash.toLowerCase()}`;
    const pdf = isPdf(path);
    // Whole-word (not substring) matching so short tokens like "food"/"karte"
    // don't match "/seafood" or "Eintrittskarten".
    const pathMatch = MENU_PATH_TOKENS.some((tok) => containsWord(pathOrHash, tok));
    const textMatch = MENU_TEXT_KEYWORDS.some((kw) => containsWord(text, kw));
    if (!pathMatch && !textMatch) continue;

    let score = 0;
    if (pathMatch) score += 3;
    if (textMatch) score += 2;
    if (pdf) score += 2;
    if (url.host === baseHost) score += 1;

    if (!best || score > best.score) best = { url: url.toString(), score, pdf };
  }

  if (best && best.score >= 3) {
    return {
      menuUrl: best.url,
      source: best.pdf ? "pdf" : "heuristic",
      format: best.pdf ? "pdf" : "html",
    };
  }
  return null;
}

export interface ExtractedOrderLinks {
  directOrderUrl: string | null;
  providerOrderUrls: string[];
}

/** Find strongly signalled order links without crawling beyond the homepage. */
export function extractOrderLinks(html: string, base: string): ExtractedOrderLinks {
  const baseHost = new URL(base).hostname.toLowerCase().replace(/^www\./, "");
  let best: { url: string; score: number } | null = null;
  const providerOrderUrls: string[] = [];
  for (const { href, text } of anchors(html)) {
    if (/^(mailto:|tel:|javascript:|#)/i.test(href)) continue;
    let url: URL;
    try {
      url = new URL(href, base);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) continue;
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const path = `${url.pathname.toLowerCase()}${url.hash.toLowerCase()}`;
    const textMatch = ORDER_TEXT_KEYWORDS.some((keyword) => containsWord(text, keyword));
    const pathMatch = ORDER_PATH_TOKENS.some((keyword) => containsWord(path, keyword));
    const providerHost = deliveryProviderIdForHost(host) !== null;
    if (providerHost) {
      if (textMatch) providerOrderUrls.push(url.toString());
      continue;
    }
    const normalizedHost = url.hostname.toLowerCase().replace(/^www\./, "");
    const sameSite =
      normalizedHost === baseHost ||
      normalizedHost.endsWith(`.${baseHost}`) ||
      baseHost.endsWith(`.${normalizedHost}`);
    // “Direct” means first-party: unrelated cross-domain order-looking links
    // are not promoted without a maintained hosted-order registry.
    if (!sameSite || (!textMatch && !pathMatch)) continue;
    const score = (textMatch ? 3 : 0) + (pathMatch ? 2 : 0) + (sameSite ? 1 : 0);
    if (!best || score > best.score) best = { url: url.toString(), score };
  }
  return {
    directOrderUrl: best && best.score >= 3 ? best.url : null,
    providerOrderUrls: [...new Set(providerOrderUrls)],
  };
}

export function extractOrderUrl(html: string, base: string): string | null {
  return extractOrderLinks(html, base).directOrderUrl;
}

/**
 * Resolve a restaurant's ordering links and menu URL from its own website. Fetches the homepage
 * (robots.txt permitting), reads schema.org `hasMenu` first, then falls back to
 * scoring menu-like anchor links. We only ever return a LINK — never rehosted
 * menu content.
 */
export async function resolveRestaurantLinks(
  websiteUrl: string,
  log: Logger,
  signal?: AbortSignal,
): Promise<RestaurantLinksResult> {
  const normalized = normalizeWebsite(websiteUrl);
  if (!normalized) return { menu: null, orderUrl: null, providerOrderUrls: [] };
  if (isDeliveryProviderWebsite(normalized)) {
    log.debug?.(`[restaurants] skipping provider storefront ${new URL(normalized).origin}`);
    return { menu: null, orderUrl: null, providerOrderUrls: [] };
  }
  const origin = new URL(normalized).origin;

  if (!(await rootCrawlAllowed(origin, log, signal))) {
    log.debug?.(`[restaurants] robots.txt disallows crawl of ${origin}`);
    return { menu: null, orderUrl: null, providerOrderUrls: [] };
  }

  const html = await fetchText(normalized, log, signal);
  if (!html) return { menu: null, orderUrl: null, providerOrderUrls: [], unreachable: true };

  const orderLinks = extractOrderLinks(html, normalized);

  return {
    menu: fromJsonLd(html, normalized) ?? fromHeuristics(html, normalized),
    orderUrl: orderLinks.directOrderUrl,
    providerOrderUrls: orderLinks.providerOrderUrls,
  };
}
