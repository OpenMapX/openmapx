#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { beginBuild } from "./build-receipt.ts";
import { mobileRoot, repoRoot } from "./context.ts";

const unsigned = process.argv.includes("--unsigned");
const apk = unsigned || process.argv.includes("--apk");
const android = join(mobileRoot, "android");
const build = await beginBuild(
  apk ? "apk" : "aab",
  unsigned ? "rehearsal" : apk ? "direct" : "candidate",
);
if (
  !readFileSync(join(android, "app/build.gradle"), "utf8").includes(
    'signingConfig signingConfigs.findByName("release")',
  )
)
  throw new Error(
    "Regenerate the project with OPENMAPX_UNSIGNED_REHEARSAL=1 or the enrolled release environment. Debug signing is not allowed.",
  );

const copy = join(android, "release-signing.properties");
if (existsSync(copy)) throw new Error("Remove stale generated signing properties before building");
if (!unsigned) {
  const source = resolve(
    process.env.OPENMAPX_ANDROID_SIGNING_PROPERTIES ??
      join(homedir(), ".openmapx/android-release.properties"),
  );
  const stat = existsSync(source) ? lstatSync(source) : null;
  if (
    !stat?.isFile() ||
    (stat.mode & 0o777) !== 0o600 ||
    realpathSync(source).startsWith(repoRoot + sep)
  )
    throw new Error("Provide an external mode-0600 Android signing properties file");
  copyFileSync(source, copy, constants.COPYFILE_EXCL);
}
try {
  execFileSync(
    "./gradlew",
    [":app:clean", apk ? ":app:assembleRelease" : ":app:bundleRelease", "--no-daemon"],
    { cwd: android, stdio: "inherit" },
  );
} finally {
  if (!unsigned) rmSync(copy, { force: true });
}
const artifact = apk
  ? unsigned
    ? "apk/release/app-release-unsigned.apk"
    : "apk/release/app-release.apk"
  : "bundle/release/app-release.aab";
await build.finish(join(android, "app/build/outputs", artifact));
