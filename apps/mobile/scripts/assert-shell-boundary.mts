#!/usr/bin/env node

/**
 * Fails when the WebView would grant the page camera or microphone capture,
 * when the Android geolocation switch is no longer off, when the WebView would
 * leave the selected origin, or when host code stops consulting the
 * shell's feature flags.
 *
 * The page is the instance's web app, with whatever UI its administrator
 * installed; that installed UI runs as page code. Native owns the microphone,
 * location, speech, notifications, session persistence and the wake lock. The
 * shell's feature flags tell host code and the web SDK's device functions to
 * leave those page APIs alone and use the bridge's bounded messages instead;
 * the flags take nothing away from the page. What binds every page script is
 * separate: the WebView loads only the selected origin, denies page camera and
 * microphone capture (and geolocation on Android), and injects no script beyond
 * the channel bootstrap. On iOS nothing denies WebView geolocation: the switch
 * this checks exists on Android only, and WebKit asks the user.
 *
 * The guard is structural rather than behavioural: it checks the sources and
 * the installed native patches that keep those limits, not a running shell.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { hasIosOnDeviceGuard } from "./voiceCapturePolicy.ts";
import { hasWebViewCaptureDenial } from "./webViewCapturePolicy.ts";
import { hasWebViewDocumentStartPolicy } from "./webViewDocumentPolicy.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

interface Finding {
  file: string;
  problem: string;
}

const findings: Finding[] = [];

function read(relativePath: string): string {
  try {
    return readFileSync(resolve(repoRoot, relativePath), "utf8");
  } catch {
    findings.push({ file: relativePath, problem: "file is missing" });
    return "";
  }
}

/**
 * The same source with comments removed.
 *
 * Several checks below look for the *absence* of a word, and these files
 * explain at length why they do not wait for negotiation. Matching prose would
 * fail the build for saying the right thing.
 */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

/** The boundary itself must not depend on a negotiated state. */
const BOUNDARY = "apps/web/src/lib/mobile/mobileShellEnvironment.ts";
const boundary = read(BOUNDARY);

if (boundary) {
  if (!/microphone:\s*false/.test(boundary)) {
    findings.push({
      file: BOUNDARY,
      problem: "the shell boundary does not disable the microphone",
    });
  }
  // Reading a handshake here would reintroduce the window this exists to close.
  const boundaryCode = withoutComments(boundary);
  for (const forbidden of ["handshake", "selectedProtocolVersion", "negotiat"]) {
    if (boundaryCode.includes(forbidden)) {
      findings.push({
        file: BOUNDARY,
        problem: `consults "${forbidden}", so the boundary would wait for negotiation`,
      });
    }
  }
}

/** No switch anywhere may re-enable what the descriptor turned off. */
const SHELL_BOUNDARY_CONSUMERS = [
  "apps/web/src/components/search/VoiceSearchButton.tsx",
  "apps/web/src/lib/navigation/useNavigationVoice.ts",
  "apps/web/src/lib/navigation/navNotify.ts",
  "apps/web/src/lib/navigation/useNavigationSessionPersistence.ts",
];

for (const file of SHELL_BOUNDARY_CONSUMERS) {
  const source = read(file);
  if (source && !source.includes("shellFeatureBoundary")) {
    findings.push({ file, problem: "no longer consults the shell feature boundary" });
  }
}

/** The signed shell must expose no page-controlled origin override or script capability. */
const APP = "apps/mobile/src/App.tsx";
const app = read(APP);

if (app) {
  if (app.includes("limitsNavigationsToAppBoundDomains")) {
    findings.push({ file: APP, problem: "would disable the bridge on added servers" });
  }
  if (
    !app.includes('originWhitelist={["*"]}') ||
    !app.includes("onShouldStartLoadWithRequest={handleNavigationRequest}") ||
    !app.includes("classifyNavigation(request.url, config)") ||
    !app.includes('if (decision === "allow-in-webview") return true;') ||
    !app.includes('if (decision === "open-system") openExternally(request.url);')
  ) {
    findings.push({
      file: APP,
      problem: "does not route every WebView request through the selected origin policy",
    });
  }
  if (!app.includes('mediaCapturePermissionGrantType="deny"')) {
    findings.push({ file: APP, problem: "does not deny page camera and microphone" });
  }
  if (!app.includes("geolocationEnabled={false}")) {
    findings.push({ file: APP, problem: "does not disable the page's own geolocation on Android" });
  }
  // `injectedJavaScript` (as opposed to the bootstrap-before-content-loaded
  // script, which publishes only a nonce) would be an arbitrary script channel.
  if (/injectedJavaScript=\{/.test(app)) {
    findings.push({ file: APP, problem: "injects arbitrary JavaScript into the page" });
  }
}

const require = createRequire(import.meta.url);
const webViewSource = join(
  dirname(require.resolve("react-native-webview/package.json")),
  "android/src/main/java/com/reactnativecommunity/webview/RNCWebChromeClient.java",
);
if (!hasWebViewCaptureDenial(readFileSync(webViewSource, "utf8"))) {
  findings.push({
    file: webViewSource,
    problem: "installed WebView capture-denial patch is missing",
  });
}

const documentSource = join(
  dirname(require.resolve("react-native-webview/package.json")),
  "android/src/main/java/com/reactnativecommunity/webview/RNCWebViewClient.java",
);
if (!hasWebViewDocumentStartPolicy(readFileSync(documentSource, "utf8")))
  findings.push({
    file: documentSource,
    problem: "installed WebView document-start patch is missing",
  });

const speechSource = join(
  dirname(require.resolve("expo-speech-recognition/package.json")),
  "android/src/main/java/expo/modules/speechrecognition/ExpoSpeechService.kt",
);
const speechCode = readFileSync(speechSource, "utf8");
if (/log\([^\n]*(?:\$resultsList|\$nonEmptyStrings)/.test(speechCode)) {
  findings.push({ file: speechSource, problem: "installed speech module logs transcripts" });
}

const speechRoot = dirname(require.resolve("expo-speech-recognition/package.json"));
if (
  !hasIosOnDeviceGuard(
    readFileSync(join(speechRoot, "ios/ExpoSpeechRecognitionModule.swift"), "utf8"),
    readFileSync(join(speechRoot, "ios/ExpoSpeechRecognizer.swift"), "utf8"),
  )
)
  findings.push({
    file: speechRoot,
    problem: "installed iOS on-device fail-closed patch is missing",
  });

if (findings.length > 0) {
  console.error("[assert-shell-boundary] the shell capability boundary is not intact:\n");
  for (const finding of findings) console.error(`  ${finding.file}: ${finding.problem}`);
  console.error(
    "\nA signed store binary whose page gains a capture capability or Android\n" +
      "geolocation, or whose WebView can load another origin, grants the page more\n" +
      "than the bridge's bounded messages. Fix the boundary rather than this check.",
  );
  process.exit(1);
}

console.log(
  "[assert-shell-boundary] the WebView keeps to the selected origin and its capture denials are in place",
);
