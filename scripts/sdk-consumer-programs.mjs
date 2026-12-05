const strict = { target: "ES2024", strict: true, noEmit: true, skipLibCheck: false };

// Node authors need both resolutions without browser peers. Browser authors use
// a bundler; NodeNext rejects extensionless imports in a MapLibre dependency's
// declarations even though the web SDK itself is valid.
export const sdkConsumerPrograms = {
  "@openmapx/integration-sdk": ["NodeNext", "Bundler"].map((moduleResolution) => ({
    ...strict,
    module: moduleResolution === "NodeNext" ? "NodeNext" : "ESNext",
    moduleResolution,
    lib: ["ES2024"],
    types: ["node"],
  })),
  "@openmapx/web-sdk": [
    {
      ...strict,
      module: "ESNext",
      moduleResolution: "Bundler",
      types: ["node", "react", "geojson"],
      jsx: "react-jsx",
      esModuleInterop: true,
    },
  ],
};
