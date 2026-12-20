import { requireNativeModule } from "expo";

// WebView widens deletion to the registrable domain and only reports it after
// starting. Conservatively allow for any public suffix list the provider uses.
// This may also protect unrelated servers under a multi-label suffix like co.uk.
function possibleSite(origin: string): string {
  const host = new URL(origin).hostname.toLowerCase().replace(/\.$/, "");
  if (host.includes(":") || /^[0-9.]+$/.test(host)) return host;
  return host.split(".").slice(-2).join(".");
}

export function assertSeparateSite(origin: string, protectedOrigins: string[]): void {
  const site = possibleSite(origin);
  if (protectedOrigins.some((other) => possibleSite(other) === site))
    throw new Error("WebView may clear another server");
}

interface WebsiteData {
  removeAsync(origin: string): Promise<void>;
  clearAllAsync(): Promise<void>;
}

export async function clearWebsiteData(origin: string | null): Promise<void> {
  const data = requireNativeModule<WebsiteData>("OpenMapXWebsiteData");
  if (origin !== null) return data.removeAsync(origin);
  if (!__DEV__) throw new Error("Debug builds only");
  return data.clearAllAsync();
}
