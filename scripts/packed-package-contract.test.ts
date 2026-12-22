import { expect, it } from "vitest";
import { checkPackedPackage, suppliedTarballs } from "./packed-package-contract.mjs";
import { sdkConsumerPrograms } from "./sdk-consumer-programs.mjs";

it("qualifies the backend SDK in NodeNext and Bundler and the browser SDK in Bundler", () => {
  expect(
    Object.fromEntries(
      Object.entries(sdkConsumerPrograms).map(([name, programs]) => [
        name,
        programs.map((program) => [program.module, program.moduleResolution]),
      ]),
    ),
  ).toEqual({
    "@openmapx/integration-sdk": [
      ["NodeNext", "NodeNext"],
      ["ESNext", "Bundler"],
    ],
    "@openmapx/web-sdk": [["ESNext", "Bundler"]],
  });
  for (const programs of Object.values(sdkConsumerPrograms)) {
    for (const program of programs) {
      expect(program.strict).toBe(true);
      expect(program.skipLibCheck).toBe(false);
      expect(program.noEmit).toBe(true);
    }
  }
  for (const program of sdkConsumerPrograms["@openmapx/integration-sdk"]) {
    expect(program.lib).toEqual(["ES2024"]);
    expect(program.types).toEqual(["node"]);
  }
});

const names = new Set(["@openmapx/integration-sdk", "@openmapx/extension-contracts"]);

it("refuses a published package without a bundled-library policy entry", () => {
  const name = "@openmapx/new-package";
  const files = new Map([
    ["package/README.md", "New package"],
    ["package/LICENSE", "Apache-2.0"],
    ["package/package.json", JSON.stringify({ name })],
  ]);
  expect(() =>
    checkPackedPackage({
      paths: [...files.keys()],
      read: (path: string) => files.get(path),
      name,
      ledgerNames: new Set([...names, name]),
      apiReport: undefined,
    }),
  ).toThrow(/@openmapx\/new-package: missing bundled-library policy/);
});

function fixture() {
  return new Map([
    [
      "package/dist/THIRD-PARTY-NOTICES.json",
      JSON.stringify({
        bundledLibraries: [{ name: "example", version: "1.0.0" }],
        notices: [
          {
            name: "example",
            version: "1.0.0",
            license: "MIT",
            licenseText: "Copyright Example. Permission granted. ".repeat(30),
          },
        ],
      }),
    ],
    ["package/README.md", "SDK"],
    ["package/LICENSE", "Apache-2.0"],
    ["package/api-report.json", "{}\n"],
    ["package/dist/index.js", 'import "zod"; import "node:fs"; import "./chunk.js";'],
    [
      "package/dist/chunk.js",
      "// ../../node_modules/.pnpm/example@1.0.0/node_modules/example/index.js\nexport const value = 1;",
    ],
    ["package/dist/index.d.ts", 'export type T = import("@openmapx/extension-contracts").T;'],
    [
      "package/package.json",
      JSON.stringify({
        name: "@openmapx/integration-sdk",
        version: "1.0.0",
        dependencies: { "@openmapx/extension-contracts": "^0.1.0", zod: "^4.6.7" },
        exports: {
          ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
          "./api-report.json": "./api-report.json",
          "./package.json": "./package.json",
        },
      }),
    ],
  ]);
}
const check = (files: Map<string, string>, license = "MIT") =>
  checkPackedPackage({
    paths: [...files.keys()],
    read: (path: string) => files.get(path),
    name: "@openmapx/integration-sdk",
    expectedVersion: "1.0.0",
    ledgerNames: names,
    apiReport: "{}\n",
    bundledAllowlist: new Map([["example", license]]),
  });
it("accepts public imports, relative chunks, builtins and exported reports", () => {
  expect(() => check(fixture())).not.toThrow();
});
it.each([
  "package/src/index.ts",
  "package/dist/host.ts",
  "package/dist/metafile-esm.json",
  "package/dist/index.js.map",
  "package/dist/index.test.js",
])("refuses leaked %s", (path) => {
  const files = fixture();
  files.set(path, "{}");
  expect(() => check(files)).toThrow(/source|metadata|private/i);
});
it.each(["@openmapx/provider-kit", "undeclared", "https://example.com/code.js"])(
  "refuses undeclared import %s",
  (specifier) => {
    const files = fixture();
    files.set("package/dist/index.d.ts", `export type T = import("${specifier}").T;`);
    expect(() => check(files)).toThrow(/undeclared import/);
  },
);
it.each(["workspace:^", "file:../contracts", "latest"])(
  "refuses non-semver public dependencies %s",
  (range) => {
    const files = fixture();
    const manifest = JSON.parse(files.get("package/package.json") ?? "{}");
    manifest.peerDependencies = { "@openmapx/extension-contracts": range };
    files.set("package/package.json", JSON.stringify(manifest));
    expect(() => check(files)).toThrow(/workspace|semver/);
  },
);
it("requires the exact committed API report", () => {
  const files = fixture();
  files.set("package/api-report.json", "{} ");
  expect(() => check(files)).toThrow(/API report/);
});
it.each(["file", "notice", "text"])("requires bundled library notice %s", (missing) => {
  const files = fixture();
  const path = "package/dist/THIRD-PARTY-NOTICES.json";
  if (missing === "file") files.delete(path);
  else {
    const report = JSON.parse(files.get(path) ?? "{}");
    if (missing === "notice") report.notices = [];
    else report.notices[0].licenseText = " ";
    files.set(path, JSON.stringify(report));
  }
  expect(() => check(files)).toThrow(/notice|licence text/);
});
it("rejects private and unexpected SDK dependencies", () => {
  for (const dependency of ["@openmapx/core", "other-library"]) {
    const files = fixture();
    const manifest = JSON.parse(files.get("package/package.json") ?? "{}");
    manifest.dependencies[dependency] = "^1.0.0";
    files.set("package/package.json", JSON.stringify(manifest));
    expect(() => check(files)).toThrow(/dependency/);
  }
});
it("requires every candidate exactly once", () => {
  expect(suppliedTarballs([], names)).toEqual(new Map());
  expect(() => suppliedTarballs(["@openmapx/integration-sdk=/tmp/sdk.tgz"], names)).toThrow(
    /all ledger/,
  );
  expect(() => suppliedTarballs(["other=/tmp/sdk.tgz"], names)).toThrow(/Unknown/);
  expect(() =>
    suppliedTarballs(
      ["@openmapx/integration-sdk=/tmp/sdk.tgz", "@openmapx/integration-sdk=/tmp/again.tgz"],
      names,
    ),
  ).toThrow(/Duplicate/);
});

it.each(["removed", "empty", "short"])(
  "refuses independently missing or incomplete notices: %s",
  (mutation) => {
    const files = fixture();
    const path = "package/dist/THIRD-PARTY-NOTICES.json";
    const report = JSON.parse(files.get(path) ?? "{}");
    if (mutation === "short") report.notices[0].licenseText = "MIT";
    else {
      report.notices = [];
      report.bundledLibraries = [];
      if (mutation === "removed") {
        report.notices.push({
          name: "other",
          version: "1.0.0",
          license: "MIT",
          licenseText: "x".repeat(1100),
        });
        report.bundledLibraries.push({ name: "other", version: "1.0.0" });
      }
    }
    files.set(path, JSON.stringify(report));
    expect(() => check(files)).toThrow(/example/);
  },
);

it("refuses an inlined declaration without a notice even when absent from the allowlist", () => {
  const files = fixture();
  files.set(
    "package/dist/geometry.d.ts",
    "// node_modules/.pnpm/@types+geojson@7946.0.16/node_modules/@types/geojson/index.d.ts\ntype Position = number[];",
  );
  expect(() => check(files)).toThrow(/@types\/geojson@7946.0.16/);
});

it.each(["d.ts", "d.mts", "d.cts"])(
  "recognizes unmarked GeoJSON %s independently of declaration notice generation",
  (extension) => {
    const files = fixture();
    files.set(
      `package/dist/geometry.${extension}`,
      'type GeoJsonTypes = GeoJSON["type"];\ninterface GeoJsonObject { type: GeoJsonTypes; }',
    );
    expect(() => check(files)).toThrow(/@types\/geojson@7946.0.16/);
  },
);

it.each([
  ["version", /missing notice for example@1.0.0/],
  ["unlisted", /unlisted is not in the bundle allowlist/],
  ["unused", /example@1.0.0 notice has no bundled library evidence/],
  ["duplicate", /duplicate notice for example@1.0.0/],
  ["attribution", /missing CC-BY attribution/],
  ["author", /missing CC-BY author/],
  ["projectUrl", /missing CC-BY projectUrl/],
] as const)("refuses notice inconsistency: %s", (mutation, message) => {
  const files = fixture();
  const path = "package/dist/THIRD-PARTY-NOTICES.json";
  const report = JSON.parse(files.get(path) ?? "{}");
  if (mutation === "version") report.notices[0].version = "2.0.0";
  if (mutation === "unlisted") report.notices.push({ ...report.notices[0], name: "unlisted" });
  if (mutation === "unused") files.set("package/dist/chunk.js", "export const value = 1;");
  if (mutation === "duplicate") report.notices.push(report.notices[0]);
  if (["attribution", "author", "projectUrl"].includes(mutation)) {
    Object.assign(report.notices[0], {
      license: "CC-BY-3.0",
      attribution: "Copyright Example",
      author: "Example",
      projectUrl: "https://example.org",
    });
    delete report.notices[0][mutation];
  }
  files.set(path, JSON.stringify(report));
  expect(() =>
    check(files, ["attribution", "author", "projectUrl"].includes(mutation) ? "CC-BY-3.0" : "MIT"),
  ).toThrow(message);
});

it.each(["@openmapx/extension-cli", "@openmapx/web-sdk"])(
  "requires independently verified notices for %s",
  (name) => {
    const files = fixture();
    files.set("package/package.json", JSON.stringify({ name }));
    files.set("package/dist/index.js", "export {};");
    files.set("package/dist/index.d.ts", "export {};");
    const checkOther = () =>
      checkPackedPackage({
        paths: [...files.keys()],
        read: (path: string) => files.get(path),
        name,
        ledgerNames: names,
        apiReport: "{}\n",
        bundledAllowlist: name === "@openmapx/web-sdk" ? new Map() : undefined,
      });
    files.delete("package/dist/THIRD-PARTY-NOTICES.json");
    expect(checkOther).toThrow(
      name === "@openmapx/web-sdk" ? /unexpected bundled libraries example@1.0.0/ : /notices/,
    );
    if (name === "@openmapx/web-sdk") {
      files.set("package/dist/chunk.js", "export const value = 1;");
      files.set(
        "package/dist/THIRD-PARTY-NOTICES.json",
        JSON.stringify({ bundledLibraries: [], notices: [] }),
      );
      expect(checkOther).not.toThrow();
      files.set(
        "package/dist/chunk.js",
        "// node_modules/.pnpm/surprise@1.2.3/node_modules/surprise/index.js\nexport {};",
      );
      expect(checkOther).toThrow(/surprise@1.2.3/);
    }
  },
);

it("requires allowlisted notices even when module markers disappear", () => {
  const files = fixture();
  files.set("package/dist/chunk.js", "export const value = 1;");
  files.set(
    "package/dist/THIRD-PARTY-NOTICES.json",
    JSON.stringify({ bundledLibraries: [], notices: [] }),
  );
  expect(() => check(files)).toThrow(/missing notice for allowlisted example/);
});

it("refuses an unlisted library even when its marker and notice agree", () => {
  const files = fixture();
  const path = "package/dist/THIRD-PARTY-NOTICES.json";
  const report = JSON.parse(files.get(path) ?? "{}");
  report.notices.push({ ...report.notices[0], name: "unlisted" });
  report.bundledLibraries.push({ name: "unlisted", version: "1.0.0" });
  files.set(path, JSON.stringify(report));
  files.set(
    "package/dist/chunk.js",
    `${files.get("package/dist/chunk.js")}\n// ../../node_modules/.pnpm/unlisted@1.0.0/node_modules/unlisted/index.js\nexport {};`,
  );
  expect(() => check(files)).toThrow(/unlisted is not in the bundle allowlist/);
});

it("refuses a relabelled licence identifier", () => {
  const files = fixture();
  const path = "package/dist/THIRD-PARTY-NOTICES.json";
  const report = JSON.parse(files.get(path) ?? "{}");
  report.notices[0].license = "Apache-2.0";
  files.set(path, JSON.stringify(report));
  expect(() => check(files)).toThrow(/example@1.0.0 licence must be MIT/);
});

it("requires the library index to agree with the notices", () => {
  const files = fixture();
  const path = "package/dist/THIRD-PARTY-NOTICES.json";
  const report = JSON.parse(files.get(path) ?? "{}");
  report.bundledLibraries = [];
  files.set(path, JSON.stringify(report));
  expect(() => check(files)).toThrow(/bundled library index differs from notices/);
});

it.each(["js", "mjs", "cjs", "d.ts", "d.mts", "d.cts"])(
  "finds bundled markers in %s modules",
  (extension) => {
    const files = fixture();
    files.set(
      `package/dist/extra.${extension}`,
      "// ../../node_modules/.pnpm/surprise@1.0.0/node_modules/surprise/index.js\nexport {};",
    );
    expect(() => check(files)).toThrow(/missing notice for surprise@1.0.0/);
  },
);

it("proves contracts contain no bundled libraries even without a notices file", () => {
  const files = new Map([
    ["package/README.md", "Contracts"],
    ["package/LICENSE", "Apache-2.0"],
    ["package/package.json", JSON.stringify({ name: "@openmapx/extension-contracts" })],
    ["package/dist/index.js", "export {};"],
  ]);
  const checkContracts = () =>
    checkPackedPackage({
      paths: [...files.keys()],
      read: (path: string) => files.get(path),
      name: "@openmapx/extension-contracts",
      ledgerNames: names,
      apiReport: undefined,
    });
  expect(checkContracts).not.toThrow();
  files.set(
    "package/dist/index.js",
    "// ../../node_modules/.pnpm/surprise@1.0.0/node_modules/surprise/index.js\nexport {};",
  );
  expect(checkContracts).toThrow(/unexpected bundled libraries.*surprise@1.0.0/);
});

it("rejects private SDK build links in the published manifest", () => {
  const files = fixture();
  const manifest = JSON.parse(files.get("package/package.json") ?? "{}");
  manifest.devDependencies = { "@openmapx/provider-kit": "^1.0.0" };
  files.set("package/package.json", JSON.stringify(manifest));
  expect(() => check(files)).toThrow(/private dependency/);
});

it("rejects a local candidate from another version before author installation", () => {
  const files = fixture();
  const manifest = JSON.parse(files.get("package/package.json") ?? "{}");
  files.set("package/package.json", JSON.stringify({ ...manifest, version: "1.0.1" }));
  expect(() => check(files)).toThrow(/version mismatch/);
});
