import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

// tsup bundles configuration helpers into the calling package. Resolve the
// legal-code data from its owning workspace in either execution context.
const require = createRequire(new URL("../extension-contracts/package.json", import.meta.url));

export function noticesForInputs(inputs, allowlist) {
  const notices = new Map();
  for (const input of inputs) {
    let directory = dirname(resolve(input));
    while (true) {
      const path = join(directory, "package.json");
      const pkg = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
      if (pkg.name) {
        if (pkg.name.startsWith("@openmapx/")) break;
        if (!allowlist.has(pkg.name)) {
          throw new Error(`${pkg.name} is not in the bundle allowlist`);
        }
        const files = readdirSync(directory).sort();
        let licenseText = files
          .filter((name) => /^(?:licen[cs]e|copying|unlicense)(?:\.(?:md|txt))?$/i.test(name))
          .map((name) => readFileSync(join(directory, name), "utf8").trim())
          .filter(Boolean)
          .join("\n\n");
        const readme = files
          .filter((name) => /^readme(?:\.(?:md|txt))?$/i.test(name))
          .map((name) => readFileSync(join(directory, name), "utf8"))
          .join("\n");
        // Some SPDX data packages ship a Creative Commons dedication in their
        // README rather than the legal code. Retain that attribution verbatim.
        const creativeCommons =
          /^CC(?:0|-BY)-/.test(pkg.license ?? "") && /Creative Commons/i.test(readme);
        if (!licenseText && creativeCommons)
          licenseText = require("spdx-license-list/full.js")[pkg.license]?.licenseText;
        if (!licenseText) throw new Error(`${pkg.name} has no licence text`);
        const attribution = files
          .filter((name) => /^(?:notice|authors)(?:\.(?:md|txt))?$/i.test(name))
          .map((name) => readFileSync(join(directory, name), "utf8").trim())
          .filter(Boolean)
          .concat(creativeCommons ? [readme.trim()] : [])
          .join("\n\n");
        const projectUrl =
          pkg.homepage ??
          (typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url);
        notices.set(`${pkg.name}@${pkg.version}`, {
          name: pkg.name,
          version: pkg.version,
          license: pkg.license,
          ...(pkg.author ? { author: pkg.author } : {}),
          ...(projectUrl ? { projectUrl } : {}),
          licenseText,
          ...(attribution ? { attribution } : {}),
        });
        break;
      }
      const parent = dirname(directory);
      if (directory === parent) throw new Error(`No package metadata for bundled input ${input}`);
      directory = parent;
    }
  }
  return [...notices.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
}

export function bundledNoticesPlugin(
  allowlist,
  { outputPath = "dist/THIRD-PARTY-NOTICES.json", declarationInputs = [] } = {},
) {
  return {
    name: "bundled-library-notices",
    setup(build) {
      build.onEnd((result) => {
        if (!result.metafile) return;
        const inputs = Object.values(result.metafile.outputs).flatMap((output) =>
          Object.entries(output.inputs)
            .filter(([, value]) => value.bytesInOutput > 0)
            .map(([path]) => path),
        );
        const notices = noticesForInputs([...inputs, ...declarationInputs], allowlist);
        mkdirSync(dirname(outputPath), { recursive: true });
        writeFileSync(
          outputPath,
          `${JSON.stringify({ bundledLibraries: notices.map(({ name, version }) => ({ name, version })), notices }, null, 2)}\n`,
        );
      });
    },
  };
}
