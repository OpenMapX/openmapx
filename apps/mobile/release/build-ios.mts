#!/usr/bin/env node
/**
 * Archives and exports the iOS app locally.
 *
 * `xcodebuild` on the generated workspace, then `-exportArchive` with the
 * committed App Store Connect export options. No credential is ever passed as
 * an argument: signing comes from the Keychain and from Xcode-managed profiles,
 * so nothing sensitive lands in shell history or a process listing.
 *
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { beginBuild } from "./build-receipt.ts";
import { mobileRoot } from "./context.ts";

const build = await beginBuild("ipa", "candidate");
const output = `${build.output}.export`;
const workspace = resolve(mobileRoot, "ios");
if (!existsSync(workspace)) {
  console.error("[release:ios] no generated iOS project; run `pnpm mobile:prebuild:check` first");
  process.exit(1);
}

const schemeIndex = process.argv.indexOf("--scheme");
const scheme = schemeIndex >= 0 ? process.argv[schemeIndex + 1] : "OpenMapX";
if (!scheme || !/^[a-zA-Z0-9 _-]+$/.test(scheme)) {
  console.error("[release:ios] --scheme needs a scheme name");
  process.exit(1);
}
const archivePath = `${build.output}.xcarchive`;

function run(command: string, args: string[]): void {
  console.log(`[release:ios] ${command} ${args.slice(0, 4).join(" ")}…`);
  execFileSync(command, args, { cwd: workspace, stdio: "inherit" });
}

run("xcodebuild", [
  "-workspace",
  `${scheme}.xcworkspace`,
  "-scheme",
  scheme,
  "-configuration",
  "Release",
  // The generic destination, so the archive is device-bound rather than
  // simulator-bound. A simulator archive cannot be uploaded and the error only
  // appears at validation.
  "-destination",
  "generic/platform=iOS",
  "-archivePath",
  archivePath,
  "archive",
  "DEBUG_INFORMATION_FORMAT=dwarf-with-dsym",
]);

run("xcodebuild", [
  "-exportArchive",
  "-archivePath",
  archivePath,
  "-exportPath",
  output,
  "-exportOptionsPlist",
  resolve(mobileRoot, "release/ExportOptions.app-store-connect.plist"),
]);

const files = readdirSync(output).filter((file) => file.endsWith(".ipa"));
if (files.length !== 1 || !files[0]) throw new Error("Expected one exported IPA");
await build.finish(resolve(output, files[0]));
console.log("[release:ios] archive", archivePath);
