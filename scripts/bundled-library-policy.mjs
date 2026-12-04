export const SDK_BUNDLED_LIBRARIES = new Set([
  "@fragaria/address-formatter",
  "@photostructure/tz-lookup",
  "@types/geojson",
  "entities",
  "escape-html",
  "parse5",
  "spdx-exceptions",
  "spdx-expression-parse",
  "spdx-license-ids",
  "undici",
]);

export const CLI_BUNDLED_LIBRARIES = new Set([
  "spdx-exceptions",
  "spdx-expression-parse",
  "spdx-license-ids",
  "spdx-license-list",
  "zod",
]);

export const WEB_BUNDLED_LIBRARIES = new Set(["@types/geojson"]);

export const PACKAGE_BUNDLED_LIBRARIES = {
  "@openmapx/integration-sdk": SDK_BUNDLED_LIBRARIES,
  "@openmapx/web-sdk": WEB_BUNDLED_LIBRARIES,
  "@openmapx/extension-cli": CLI_BUNDLED_LIBRARIES,
};
