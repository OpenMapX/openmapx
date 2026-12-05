export const SDK_BUNDLED_LIBRARIES = new Map([
  ["@fragaria/address-formatter", "MIT"],
  ["@photostructure/tz-lookup", "CC0-1.0"],
  ["@types/geojson", "MIT"],
  ["entities", "BSD-2-Clause"],
  ["escape-html", "MIT"],
  ["parse5", "MIT"],
  ["spdx-exceptions", "CC-BY-3.0"],
  ["spdx-expression-parse", "MIT"],
  ["spdx-license-ids", "CC0-1.0"],
  ["undici", "MIT"],
]);

export const CLI_BUNDLED_LIBRARIES = new Map([
  ["acorn", "MIT"],
  ["undici", "MIT"],
  ["spdx-exceptions", "CC-BY-3.0"],
  ["spdx-expression-parse", "MIT"],
  ["spdx-license-ids", "CC0-1.0"],
  ["spdx-license-list", "CC0-1.0"],
  ["zod", "MIT"],
]);

export const WEB_BUNDLED_LIBRARIES = new Map([["@types/geojson", "MIT"]]);

/** Every declaration package the web build may inline, including its independent signature. */
export const WEB_BUNDLED_DECLARATIONS = [
  {
    name: "@types/geojson",
    module: "geojson",
    entry: "@types/geojson/index.d.ts",
    signature: /\b(?:type GeoJsonTypes\s*=|interface GeoJsonObject\b)/,
  },
];

export const PACKAGE_BUNDLED_LIBRARIES = {
  "@openmapx/integration-sdk": SDK_BUNDLED_LIBRARIES,
  "@openmapx/web-sdk": WEB_BUNDLED_LIBRARIES,
  "@openmapx/extension-cli": CLI_BUNDLED_LIBRARIES,
  "@openmapx/extension-contracts": new Map(),
};
