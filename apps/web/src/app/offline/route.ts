import { THEME_COLORS } from "@openmapx/core/theme";
import { headers } from "next/headers";
import { getLocale, getTranslations } from "next-intl/server";
import { OFFLINE_APP_DOCUMENT_URL } from "@/lib/offlineApp";

const palette = (scheme: keyof typeof THEME_COLORS) => {
  const { background, text, textSecondary, primary, onPrimary } = THEME_COLORS[scheme];
  return `--background:${background};--text:${text};--secondary:${textSecondary};--primary:${primary};--on-primary:${onPrimary}`;
};

/**
 * What the service worker answers when a document cannot be loaded, whatever
 * its address. It is a complete document of its own: the app would start at an
 * address whose content it does not have, and its files may be missing.
 * The worker stores it without cookies, so the language is the browser's.
 * The map page has a copy of the app in browsers with downloaded areas; then
 * this page leads there.
 */
export async function GET() {
  const [locale, t] = await Promise.all([getLocale(), getTranslations("offline")]);
  const nonce = (await headers()).get("x-nonce") ?? "";

  // The phone shell looks for the marker on `main` and opens its own map instead.
  // Following the link would lose the fragment, where an invitation keeps its token.
  const html = `<!DOCTYPE html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="${THEME_COLORS.light.background}">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${THEME_COLORS.dark.background}">
<title>${t("pageTitle")} | OpenMapX</title>
<style>
:root{color-scheme:light dark;${palette("light")}}
@media (prefers-color-scheme:dark){:root{${palette("dark")}}}
body{margin:0;background:var(--background);color:var(--text);font:14px/20px system-ui,sans-serif}
main{display:grid;min-height:100dvh;box-sizing:border-box;padding:40px 24px;place-content:center;justify-items:center;text-align:center}
svg{width:32px;padding:16px;border-radius:50%;background:color-mix(in srgb,var(--primary) 15%,transparent);color:var(--primary)}
h1{margin:24px 0 12px;font-size:24px;line-height:32px;font-weight:600}
p{max-width:448px;margin:0 0 32px;color:var(--secondary)}
a{margin:0 0 12px;padding:8px 16px;border-radius:999px;background:var(--primary);color:var(--on-primary);font-weight:500;text-decoration:none}
a:not([hidden])~a{background:none;color:var(--primary)}
a:focus-visible{outline:2px solid var(--text);outline-offset:2px}
</style>
</head>
<body>
<main data-openmapx-offline>
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 2l20 20M8.5 16.5a5 5 0 017 0M2 8.82a15 15 0 014.17-2.65M10.66 5c4.01-.36 8.14.9 11.34 3.76M16.85 11.25a10 10 0 015.15 1.5M5 13.06a10 10 0 015.17-1.46M12 20h.01"/></svg>
<h1>${t("pageTitle")}</h1>
<p>${t("pageDescription")}</p>
<p hidden>${t("pageDescriptionWithMap")}</p>
<a href="/" hidden>${t("openMap")}</a>
<a href="">${t("retry")}</a>
</main>
<script nonce="${nonce}">
document.querySelector('a[href=""]').addEventListener("click",(event)=>{event.preventDefault();location.reload()});
caches.match("${OFFLINE_APP_DOCUMENT_URL}").then((app)=>{if(app)for(const part of document.querySelectorAll('p,a[href="/"]'))part.hidden=!part.hidden});
</script>
</body>
</html>
`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}
