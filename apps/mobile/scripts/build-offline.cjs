// Bundle the browser graph separately. Metro and Hermes see only an HTML string.
const { createHash } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { buildSync } = require("esbuild");
const { ATTRIBUTION_LOGO_ASSETS } = require("../../web/src/lib/attributionLogoAssets.ts");
const mapAssetNotices = require("../../web/scripts/map-asset-notices.cjs");

const web = resolve(__dirname, "../../web");
const read = (file) => readFileSync(resolve(web, file), "utf8");
const data = (file, type) =>
  `data:${type};base64,${readFileSync(resolve(web, file)).toString("base64")}`;
const bundle = (entry, define) =>
  buildSync({
    absWorkingDir: web,
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: "browser",
    target: ["safari16.4", "chrome110"],
    format: "iife",
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.url": '"about:blank"',
      ...define,
    },
    minify: true,
  }).outputFiles[0].text;

const libre = "node_modules/maplibre-gl/dist";
const font = "node_modules/@fontsource-variable/plus-jakarta-sans";
const worker = bundle(`${libre}/maplibre-gl-worker.mjs`);
const sprites = {};
for (const suffix of ["", "@2x"]) {
  for (const [ext, type] of [
    ["png", "image/png"],
    ["json", "application/json"],
  ]) {
    const file = `sprite${suffix}.${ext}`;
    sprites[`bundled://styles/${file}`] = data(`public/styles/${file}`, type);
  }
}
// Include only messages used by the entry. Importing the i18n barrel would
// duplicate both complete hosted catalogs in every phone binary.
function messages(locale) {
  const catalog = JSON.parse(read(`../../packages/i18n/locales/${locale}.json`));
  const select = (section, keys) =>
    Object.fromEntries(
      keys.map((key) => {
        const value = catalog[section][key];
        if (!value) throw new Error(`Missing ${locale} message ${section}.${key}`);
        return [key, value];
      }),
    );
  return {
    common: select("common", ["close", "dataModified"]),
    footer: select("footer", [
      "attributions",
      "terms",
      "termsOfUse",
      "licenceVariesByItem",
      "sourceLink",
      "additionalSource",
      "retrieved",
    ]),
    navigation: select("navigation", [
      "recenter",
      "waitingForGps",
      "arrived",
      "weakGps",
      "offlineRerouteUnavailable",
      "offlineMapNotDownloaded",
    ]),
    settings: select("settings", [
      "offlineVerifying",
      "offlineNativeRecovery",
      "noAreas",
      "overviewTitle",
    ]),
    mobileShell: select("mobileShell", [
      "areaUnavailable",
      "areaCreditUnavailable",
      "updateRequired",
    ]),
  };
}
const script = bundle("src/lib/mobile/offlineEntry.ts", {
  OFFLINE_LOGOS: JSON.stringify(
    Object.fromEntries(
      Object.values(ATTRIBUTION_LOGO_ASSETS)
        .flatMap(({ src, darkSrc }) => (darkSrc ? [src, darkSrc] : [src]))
        .map((path) => [
          path,
          data("public" + path, path.endsWith(".svg") ? "image/svg+xml" : "image/png"),
        ]),
    ),
  ),
  OFFLINE_COPY: JSON.stringify({ de: messages("de"), en: messages("en") }),
  OFFLINE_WORKER: JSON.stringify(worker),
  OFFLINE_SPRITES: JSON.stringify(sprites),
  OFFLINE_LATIN: JSON.stringify(
    data(`${font}/files/plus-jakarta-sans-latin-wght-normal.woff2`, "font/woff2"),
  ),
});
const inlineScript = script.replace(/<\/script/gi, "<\\/script");
const scriptHash = createHash("sha256").update(inlineScript).digest("base64");
const html = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${scriptHash}'; worker-src blob: data:; connect-src blob: data:; img-src blob: data:; style-src 'unsafe-inline'; font-src data: blob:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<style>
${read(`${libre}/maplibre-gl.css`)}
@font-face{font-family:Material Icons;src:url(${data("public/fonts/MaterialIcons-Regular.woff2", "font/woff2")})}
${read("src/lib/mobile/offlineEntry.css")}
</style>
<body><header><select hidden></select><button hidden><span>my_location</span></button></header>
<strong hidden></strong><div role="status"></div><main></main><footer></footer>
<script>${inlineScript}</script>
<!-- ${read(`${font}/LICENSE`)}
${read("node_modules/maplibre-gl/LICENSE.txt")}
${mapAssetNotices.map(({ name, licenseText }) => `${name}\n${licenseText}`).join("\n")} -->`;
writeFileSync(
  resolve(__dirname, "../assets/offline.generated.js"),
  `export const offlineHtml = ${JSON.stringify(html)};\n`,
);
