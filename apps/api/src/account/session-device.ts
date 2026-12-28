import type { AccountSession } from "@openmapx/core/api-contracts";

type Device = Pick<AccountSession, "browser" | "system">;

/** The product token a browser adds to name itself, where it has one. */
const BROWSER_TOKENS = new Map<string, Device["browser"]>([
  ["Firefox", "Firefox"],
  ["FxiOS", "Firefox"],
  ["CriOS", "Chrome"],
  ["Edg", "Edge"],
  ["EdgA", "Edge"],
  ["EdgiOS", "Edge"],
  ["OPR", "Opera"],
  ["OPT", "Opera"],
  ["SamsungBrowser", "Samsung Internet"],
]);

/** Tokens many browsers send for compatibility, so they name none. */
const SHARED_TOKENS = new Set(["AppleWebKit", "Chrome", "Gecko", "Mobile", "Safari", "Version"]);

function systemOf(platform: string, tokens: ReadonlySet<string>): Device["system"] {
  if (platform.startsWith("Windows NT")) return "Windows";
  if (platform.startsWith("iPhone")) return "iOS";
  if (platform.startsWith("iPad")) return "iPadOS";
  // Every browser on an iPad runs on WebKit and reports a Mac by default.
  if (platform.startsWith("Macintosh"))
    return tokens.has("Chrome") || tokens.has("Firefox") ? "macOS" : "macOS/iPadOS";
  if (/\bAndroid\b/.test(platform)) return "Android";
  if (/^X11; CrOS\b/.test(platform)) return "ChromeOS";
  if (/^X11;.*\bLinux\b/.test(platform)) return "Linux";
  return null;
}

function browserOf(tokens: ReadonlySet<string>, system: Device["system"]): Device["browser"] {
  const own = [...tokens].filter((token) => !SHARED_TOKENS.has(token));
  // Two names, or one not listed here, mean a browser that only resembles a known one.
  if (own.length > 0) return own.length === 1 ? (BROWSER_TOKENS.get(own[0] ?? "") ?? null) : null;
  // Chrome sends no version token of its own; an app's web view on Android does.
  if (tokens.has("Chrome")) return tokens.has("Version") ? null : "Chrome";
  // Other WebKit browsers send the same tokens, but Safari runs on Apple's systems only.
  const apple = system === "iOS" || system === "iPadOS" || system === "macOS/iPadOS";
  return apple && tokens.has("Safari") && tokens.has("Version") ? "Safari" : null;
}

/**
 * The browser and operating system a sign-in reported, as far as its user agent
 * tells them. Whatever is not recognised stays null rather than guessed.
 */
export function sessionDevice(userAgent: string | null): Device {
  const [, platform, products] = /^Mozilla\/5\.0 \(([^)]*)\) (.*)$/.exec(userAgent ?? "") ?? [];
  if (platform === undefined || products === undefined) return { browser: null, system: null };
  const tokens = new Set(
    Array.from(products.matchAll(/([^\s/()]+)\/\d/g), ([, token = ""]) => token),
  );
  const system = systemOf(platform, tokens);
  return { browser: browserOf(tokens, system), system };
}
