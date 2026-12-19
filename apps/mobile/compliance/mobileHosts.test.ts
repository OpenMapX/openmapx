import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Which hosts the installed app can reach.
 *
 * Native requests use the server you choose. This scan covers hard-coded
 * hosts, not the user-entered address or providers the web page contacts.
 *
 * This scans the committed native source for anything that looks like an
 * absolute URL. A new hard-coded endpoint — an analytics beacon, a crash
 * reporter, a "just this once" fetch — would appear here, which is the point:
 * the data-practice registry declares what leaves the device, and a host that no
 * row covers is a practice nobody reviewed.
 */

const mobileSrc = resolve(import.meta.dirname, "../src");
const mobileConfig = resolve(import.meta.dirname, "../config");

/** Hosts a string literal may legitimately name in the native source. */
const ALLOWED = new Set([
  // The compiled default origin and its official identity.
  "openmapx.com",
  "www.openmapx.com",
  // Schema and documentation URLs in comments and JSON schemas.
  "json-schema.org",
  "developer.apple.com",
  "developer.android.com",
  "docs.expo.dev",
  "webkit.org",
  "www.rfc-editor.org",
  "www.better-auth.com",
  "nextjs.org",
  "reactnative.dev",
  "github.com",
  "openmapx.org",
  // Map credit links on the bundled offline page. The app never contacts them;
  // a tap hands the link to the system browser.
  "www.openstreetmap.org",
  "openmaptiles.org",
  "openfreemap.org",
  // Localhost forms used by development configuration.
  "localhost",
  "127.0.0.1",
  "10.0.2.2",
]);

/** Files whose URLs are examples rather than endpoints. */
const SKIP_SUFFIXES = [".test.ts", ".test.tsx", ".md", ".json"];
/** Directories of test-only helpers, which the app never imports. */
const SKIP_DIRECTORIES = new Set(["testing"]);

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry)) continue;
      found.push(...sourceFiles(path));
      continue;
    }
    if (!/\.(ts|tsx|mts)$/.test(entry)) continue;
    if (SKIP_SUFFIXES.some((suffix) => entry.endsWith(suffix))) continue;
    found.push(path);
  }
  return found;
}

/** Strips comments, where documentation links legitimately live. */
function withoutComments(source: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.JSX, source);
  const code: string[] = [];
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (
      token !== ts.SyntaxKind.SingleLineCommentTrivia &&
      token !== ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      code.push(scanner.getTokenText());
    }
  }
  return code.join("");
}

function hostsIn(source: string): string[] {
  const hosts: string[] = [];
  for (const [, host] of withoutComments(source).matchAll(/https?:\/\/([A-Za-z0-9._-]+)/g)) {
    if (host) hosts.push(host.toLowerCase());
  }
  return hosts;
}

const files = [...sourceFiles(mobileSrc), ...sourceFiles(mobileConfig)];

describe("the installed app's reachable hosts", () => {
  it("discloses the server check and the recipient of native route requests", () => {
    const { practices } = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "data-practices.json"), "utf8"),
    ) as { practices: Array<{ id: string; recipient?: string; endpoint?: string }> };
    for (const id of [
      "server-check",
      "car-search-proximity",
      "route-request-coordinates",
      "reroute-coordinates",
      "transit-plan-and-refresh",
      "saved-journeys",
    ]) {
      expect(practices.find((row) => row.id === id)?.recipient).toContain("the server you choose");
    }
    expect(practices.find((row) => row.id === "server-check")?.endpoint).toBe("GET /health");
  });

  it("names no undeclared host in native source or configuration", () => {
    expect(files).toContain(join(mobileSrc, "App.tsx"));
    for (const file of files) {
      const undeclared = hostsIn(readFileSync(file, "utf8")).filter((host) => !ALLOWED.has(host));
      expect(undeclared, file).toEqual([]);
    }
  });

  it("contains no analytics, crash-reporting or push endpoint", () => {
    const forbidden = [
      "sentry",
      "bugsnag",
      "crashlytics",
      "firebase",
      "amplitude",
      "mixpanel",
      "segment.io",
      "google-analytics",
      "onesignal",
      "expo.dev/--/api/v2/push",
    ];

    for (const file of files) {
      const source = withoutComments(readFileSync(file, "utf8")).toLowerCase();
      for (const needle of forbidden) {
        expect({ file, needle, present: source.includes(needle) }).toEqual({
          file,
          needle,
          present: false,
        });
      }
    }
  });

  it("references no over-the-air update channel", () => {
    for (const file of files) {
      const source = withoutComments(readFileSync(file, "utf8"));
      // `expo-updates` would let a native binary change after review.
      expect(source).not.toContain("expo-updates");
      expect(source).not.toContain("EXPO_UPDATE_URL");
    }
  });
});
