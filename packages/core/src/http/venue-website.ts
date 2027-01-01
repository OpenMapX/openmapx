import { toHttpUrl } from "./httpUrl";
import { robotsAllow } from "./robots-txt";
import { type SafeTextResponse, safeFetchHopForPurpose } from "./safe-download";
import { SafeFetchHttpError } from "./safe-fetch-error";
import { USER_AGENT_CONTACT } from "./userAgent";

const TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 4;
const PRODUCT_TOKEN = USER_AGENT_CONTACT.split("/", 1)[0] ?? "";

export interface VenueWebsitePage {
  html: string;
  /** Where the page was read after redirects; its relative links resolve against this. */
  url: string;
}

/** The address of a venue's website as it is read: always HTTPS, without a fragment. */
export function venueWebsiteUrl(website: string): string | null {
  const absolute = toHttpUrl(website);
  return absolute ? httpsPage(absolute) : null;
}

function httpsPage(address: string, base?: string): string | null {
  const url = URL.parse(address, base);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return null;
  // Map data often still names the plain HTTP address of a site that serves
  // HTTPS. A site that only answers over HTTP is not read.
  url.protocol = "https:";
  url.hash = "";
  return url.port || url.username || url.password ? null : url.href;
}

const PAGE = {
  acceptedContentTypeSubstrings: ["html", "text"],
  headers: { "User-Agent": USER_AGENT_CONTACT, Accept: "text/html,application/xhtml+xml" },
  maxBytes: 800_000,
};
const ROBOTS = {
  headers: { "User-Agent": USER_AGENT_CONTACT, Accept: "text/plain" },
  maxBytes: 500 * 1024,
};

async function readHop(url: string, kind: typeof PAGE | typeof ROBOTS, signal: AbortSignal) {
  return safeFetchHopForPurpose("venue-website", url, {
    ...kind,
    allowPrivateHosts: [],
    signal,
    timeoutMs: TIMEOUT_MS,
    truncate: true,
  });
}

/**
 * Follow redirects one request at a time, so each destination is authorized,
 * resolved to a public address and, for pages, checked against its own
 * robots.txt before it is contacted.
 */
async function read(
  start: string,
  kind: typeof PAGE | typeof ROBOTS,
  signal: AbortSignal,
  mayRead?: (url: URL) => Promise<boolean>,
): Promise<{ response: SafeTextResponse; url: string } | null> {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (mayRead && !(await mayRead(new URL(url)))) return null;
    const response = await readHop(url, kind, signal);
    if (response.status < 300) return { response, url };
    const next = httpsPage(response.headers.get("location") ?? "", url);
    if (!next) throw new Error(`Redirect from ${new URL(url).hostname} cannot be followed`);
    url = next;
  }
  throw new Error(`Too many redirects from ${new URL(start).hostname}`);
}

/**
 * Read one page of a venue's own website, such as a restaurant's or hotel's
 * homepage, to find the links it offers. The only reader of addresses that come
 * from map data: GET over HTTPS, public hosts, a time and size limit, and
 * nothing about the visitor in the request. The host authorizes it as the
 * separate `venue-website` source.
 *
 * Returns null when robots.txt or the caller excludes the page, and rejects when the website
 * could not be read, so a caller never mistakes an outage for a missing link.
 */
export async function readVenueWebsite(
  website: string,
  options: {
    signal?: AbortSignal;
    /** Leaves out a site that is not the venue's own, also when a redirect leads there. */
    exclude?: (url: URL) => boolean;
  } = {},
): Promise<VenueWebsitePage | null> {
  const start = venueWebsiteUrl(website);
  if (!start) throw new Error("Not a readable website address");
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const robots = new Map<string, string>();
  const page = await read(start, PAGE, signal, async (url) => {
    if (options.exclude?.(url)) return false;
    let rules = robots.get(url.origin);
    if (rules === undefined) {
      rules = await readRobots(url.origin, signal);
      robots.set(url.origin, rules);
    }
    return robotsAllow(rules, PRODUCT_TOKEN, url.pathname + url.search);
  });
  return page && { html: page.response.text, url: page.url };
}

/** The rules of an origin. A site that says it has none (4xx) has none; one that fails is not read. */
async function readRobots(origin: string, signal: AbortSignal): Promise<string> {
  try {
    return (await read(`${origin}/robots.txt`, ROBOTS, signal))?.response.text ?? "";
  } catch (error) {
    if (error instanceof SafeFetchHttpError && error.status >= 400 && error.status < 500) return "";
    throw error;
  }
}
