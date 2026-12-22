import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readMobileConfig } from "../config/mobileConfig.ts";
import { readVersion } from "./context.ts";

// Build resources must load in Expo's config-plugin process as plain Node modules.
// Both stores sign these resources. No signing configuration belongs here.
export const BUILD_FILE = "openmapx-build.json";
export const NOTICES_FILE = "openmapx-notices.json";

function notices(root: string) {
  const mobile = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const dependency = (directory: string) => {
    const { name, version, license } = JSON.parse(
      readFileSync(join(directory, "package.json"), "utf8"),
    );
    const files = readdirSync(directory)
      .filter((name) => /^(licen[cs]e|notice)(\..*)?$/i.test(name))
      .sort();
    if (!files.length || !license || !name || !version)
      throw new Error(`Missing notice for ${name}`);
    return {
      name,
      version,
      license,
      text: files.map((name) => readFileSync(join(directory, name), "utf8")).join("\n"),
    };
  };
  const runtime = Object.keys(mobile.dependencies)
    .sort()
    .map((name) => dependency(join(root, "node_modules", name)));
  const bundled = [
    "maplibre-gl",
    "@fontsource-variable/plus-jakarta-sans",
    "@mui/icons-material",
  ].map((name) => dependency(resolve(root, "../web/node_modules", name)));
  const icons = {
    name: "Material Icons",
    license: "Apache-2.0",
    text: readFileSync(join(root, "node_modules/@openmapx/core/LICENSE"), "utf8"),
  };
  return JSON.stringify({
    shell: { name: mobile.name, license: mobile.license },
    packages: [...runtime, ...bundled, icons],
  });
}

export function buildResources(root: string) {
  const mobile = readMobileConfig(process.env);
  const version = readVersion();
  let commit = "development";
  try {
    commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    if (mobile.release) throw new Error("A release requires a source commit");
  }
  return {
    [BUILD_FILE]: JSON.stringify({
      format: 1,
      origin: mobile.webOrigin,
      protocol: version.protocol.max,
      commit,
    }),
    [NOTICES_FILE]: notices(root),
  };
}
