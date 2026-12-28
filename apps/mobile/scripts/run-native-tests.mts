#!/usr/bin/env node
/**
 * Runs the project-owned native unit tests.
 *
 * Policy suites cover navigation audio cue deduplication, locale/rate/input
 * bounds and navigation surface payload/ownership fences. Robolectric also
 * checks Android notification action intents against Android framework types.
 * OS presentation, delivery and background execution still require device
 * checks; neither a unit test nor a native build establishes those behaviors.
 *
 *   - Swift: SwiftPM packages compile policy and surface payload sources.
 *   - Kotlin: JVM unit-test source sets inside the committed modules, run
 *     through the regenerated Gradle project, which also compiles the modules
 *     and the app that contains them.
 *
 * `swift` or `kotlin` as the only argument runs that half, for machines that
 * have one of the toolchains.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const mobileRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const modulesRoot = join(mobileRoot, "modules");

/** The committed native modules that contain `part`. */
function modulesWith(part: string): string[] {
  const found = readdirSync(modulesRoot).filter((module) =>
    existsSync(join(modulesRoot, module, part)),
  );
  if (found.length === 0) throw new Error(`no module in ${modulesRoot} contains ${part}`);
  return found;
}

// The repository augments `NodeJS.ProcessEnv` with required keys, so extra
// variables are typed as a plain record and merged onto the real environment.
function run(command: string, args: string[], cwd: string, env: Record<string, string> = {}): void {
  execFileSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } });
}

function capture(command: string, args: string[]): string | null {
  try {
    return execFileSync(command, args, { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function runSwiftTests(): void {
  if (process.platform !== "darwin") {
    throw new Error("the Swift policy tests require macOS with the Xcode toolchain");
  }
  for (const module of modulesWith("Package.swift")) {
    console.log(`\n[native-tests] swift test — ${module}`);
    run("swift", ["test"], join(modulesRoot, module));
  }
}

/**
 * The Android Gradle Plugin does not support every JDK the machine may default
 * to, so a supported one is selected explicitly rather than inherited.
 */
function resolveJavaHome(): string {
  if (process.env.JAVA_HOME && existsSync(process.env.JAVA_HOME)) return process.env.JAVA_HOME;
  for (const version of ["21", "17"]) {
    const home = capture("/usr/libexec/java_home", ["-v", version]);
    if (home && existsSync(home)) return home;
  }
  throw new Error(
    "no supported JDK found; install JDK 17 or 21, or set JAVA_HOME before running the native tests",
  );
}

function resolveAndroidSdk(): string {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(process.env.HOME ?? "", "Library/Android/sdk"),
    join(process.env.HOME ?? "", "Android/Sdk"),
  ].filter((value): value is string => Boolean(value));
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error("no Android SDK found; set ANDROID_HOME before running the native tests");
  }
  return found;
}

function runKotlinTests(): void {
  const androidProject = join(mobileRoot, "android");
  if (!existsSync(androidProject)) {
    // The Gradle project is build output; regenerate it rather than requiring a
    // developer to remember a prior step. Pods are irrelevant here.
    console.log("\n[native-tests] generating the Android project for the JVM test run");
    run("npx", ["--no-install", "expo", "prebuild", "-p", "android", "--no-install"], mobileRoot);
  }
  const modules = modulesWith("android/build.gradle");
  console.log(`\n[native-tests] gradle — ${modules.join(", ")}`);
  const androidSdk = resolveAndroidSdk();
  run(
    "./gradlew",
    [
      ...modules.map((module) => `:${module}:testDebugUnitTest`),
      ":app:compileDebugKotlin",
      // Merges the manifests of all modules.
      ":app:processDebugMainManifest",
      "--no-daemon",
    ],
    androidProject,
    {
      JAVA_HOME: resolveJavaHome(),
      ANDROID_HOME: androidSdk,
      ANDROID_SDK_ROOT: androidSdk,
    },
  );
}

function main(half: string | undefined): number {
  try {
    if (half !== undefined && half !== "swift" && half !== "kotlin")
      throw new Error(`unknown argument "${half}"; use "swift", "kotlin" or none`);
    if (half !== "kotlin") runSwiftTests();
    if (half !== "swift") runKotlinTests();
    console.log(`\n[native-tests] ${half ?? "swift and kotlin"} suites passed`);
    return 0;
  } catch (error) {
    console.error(`\n[native-tests] ${(error as Error).message}`);
    return 1;
  }
}

process.exitCode = main(process.argv[2]);
