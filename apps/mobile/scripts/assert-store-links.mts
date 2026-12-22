#!/usr/bin/env node
/**
 * Validates the published association files against the recorded identities.
 *
 * `--render` renders them with the well-known service's own script from the
 * recorded identities, as a deployment configured with those values would serve
 * them. `--local <dir>` reads files from a directory, for example ones copied
 * out of a running container. Without either, they are fetched over HTTPS from
 * the configured build origin, which is the only way to catch the failures that only
 * exist in production: a redirect, a login wall, a CDN serving the wrong
 * content type.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readMobileWebOrigin } from "../config/mobileConfig.ts";
import { renderAppLinks, settingsForIdentities } from "./renderAppLinks.ts";
import {
  checkAll,
  checkReleaseIdentities,
  isPlaceholder,
  type LinkFinding,
  MAX_ASSOCIATION_BYTES,
  type PublicSigningIdentities,
} from "./storeLinks.ts";

const mobileRoot = resolve(import.meta.dirname, "..");

const identities = JSON.parse(
  readFileSync(resolve(mobileRoot, "release/public-signing-identities.json"), "utf8"),
) as PublicSigningIdentities;

const target = process.argv.includes("--distributed")
  ? "distributed"
  : process.argv.includes("--candidate")
    ? "candidate"
    : "development";
if (
  target === "distributed" &&
  (process.argv.includes("--render") || process.argv.includes("--local"))
)
  throw new Error("Distribution requires both served HTTPS associations");
if (
  target !== "development" &&
  !process.argv.includes("--render") &&
  !process.argv.includes("--local") &&
  checkReleaseIdentities(identities).length
)
  throw new Error("Store identities pending enrollment or invalid");
const localIndex = process.argv.indexOf("--local");
const localDir = localIndex >= 0 ? process.argv[localIndex + 1] : null;
if (localIndex >= 0 && (!localDir || localDir.startsWith("--")))
  throw new Error("Supply a directory for --local");

let files: { apple?: string; assetlinks?: string } = {};
let sourceLabel: string;

if (process.argv.includes("--render")) {
  // An identity that has not been issued yet stays unset, so that platform's
  // file claims nothing and only the identity check reports it as pending.
  const issued = {
    apple: !isPlaceholder(identities.apple.teamId),
    google: !isPlaceholder(identities.google.playAppSigningSha256),
  };
  const rendered = renderAppLinks(settingsForIdentities(identities, issued));
  files = {
    ...(issued.apple ? { apple: rendered.apple } : {}),
    ...(issued.google ? { assetlinks: rendered.assetlinks } : {}),
  };
  sourceLabel = "files rendered from the recorded identities";
} else if (localDir) {
  const base = resolve(process.cwd(), localDir);
  const applePath = resolve(base, "apple-app-site-association");
  const assetPath = resolve(base, "assetlinks.json");
  files = {
    ...(existsSync(applePath) ? { apple: readFileSync(applePath, "utf8") } : {}),
    ...(existsSync(assetPath) ? { assetlinks: readFileSync(assetPath, "utf8") } : {}),
  };
  sourceLabel = base;
} else {
  // The signing record must agree with the build, but cannot select the request host.
  const origin = readMobileWebOrigin(process.env, true).origin;
  if (identities.origin !== origin)
    throw new Error("Association origin must match OPENMAPX_MOBILE_WEB_ORIGIN");
  const fetched: Record<string, string> = {};
  for (const [key, path] of [
    ["apple", "/.well-known/apple-app-site-association"],
    ["assetlinks", "/.well-known/assetlinks.json"],
  ] as const) {
    // `redirect: "error"` on purpose: both platforms refuse a redirected
    // association file, so following one here would report a pass the OS will
    // not agree with.
    const response = await fetch(`${origin}${path}`, {
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      cache: "no-store",
    });
    if (!response.ok) {
      console.error(`[assert-store-links] ${path} returned HTTP ${response.status}`);
      process.exit(1);
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!/^application\/json(?:;|$)/i.test(contentType)) {
      console.error(
        `[assert-store-links] ${path} served as "${contentType}", not application/json`,
      );
      process.exit(1);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing association document");
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > MAX_ASSOCIATION_BYTES) {
        await reader.cancel();
        throw new Error("Association document exceeds 128 KiB");
      }
      chunks.push(value);
    }
    fetched[key] = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  }
  files = fetched;
  sourceLabel = origin;
}

const findings: LinkFinding[] = checkAll(identities, files, target);
const errors = findings.filter((finding) => finding.severity === "error");
const pending = findings.filter((finding) => finding.severity === "pending");

for (const finding of errors)
  console.error(`[assert-store-links] ✗ ${finding.file}: ${finding.message}`);
for (const finding of pending)
  console.log(`[assert-store-links] … ${finding.file}: ${finding.message}`);

if (errors.length > 0) process.exit(1);

if (pending.length > 0) {
  console.log(
    `\n[assert-store-links] ${sourceLabel}: structurally valid, but the identities have not been\n` +
      "issued yet. Verified links cannot work until store enrollment completes and the real\n" +
      "Team ID and Play app-signing fingerprint replace the placeholders.",
  );
  // Not a failure: this is the expected state before enrollment, and failing
  // here would mean the check can never pass until an external step happens.
  process.exit(0);
}

console.log(`[assert-store-links] ${sourceLabel}: associations match the recorded identities`);
