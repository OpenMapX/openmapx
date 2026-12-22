#!/usr/bin/env node
import { readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { readBoundedRegularFile } from "@openmapx/core/release-files";
import { type BuildReceipt, readArtifactIdentity, verifyArtifact } from "./artifact-identity.ts";
import { assertLinks } from "./build-receipt.ts";
import { sha256 } from "./release-manifest.ts";

// The release directory must contain exactly the receipt and its one named artifact.
// Never infer either from the verifier's checkout, marketing version or directory order.
const args = process.argv.slice(2);
function option(flag: string) {
  const i = args.indexOf(flag);
  if (i === -1) return null;
  const value = args[i + 1];
  if (args.lastIndexOf(flag) !== i || !value || value.startsWith("-"))
    throw new Error(`Supply one value for ${flag}`);
  return value;
}
const file = option("--receipt");
const distributed = option("--distributed");
const digest = option("--sha256");
const candidate = args.includes("--candidate");
if (!file || args.length !== 2 + (distributed ? 2 : 0) + (digest ? 2 : 0) + (candidate ? 1 : 0))
  throw new Error(
    "Use --receipt FILE [--sha256 RECEIPT_SHA256] [--candidate] [--distributed FILE]",
  );
const path = resolve(file);
if (basename(path) !== "receipt.json") throw new Error("Invalid build receipt");
const { bytes } = readBoundedRegularFile(path, { label: "Build receipt", maxBytes: 128 * 1024 });
if (digest && sha256(bytes) !== digest) throw new Error("Receipt digest mismatch");
const receipt = JSON.parse(bytes.toString("utf8")) as BuildReceipt;
if (receipt.target === "candidate" && !digest)
  throw new Error(
    "Supply --sha256 from the trusted build record to verify an upload or distributed build",
  );
const name = receipt.manifest.artifacts[0]?.path;
const directory = dirname(path);
if (
  !name ||
  name !== basename(name) ||
  !["apk", "ipa", "aab"].includes(receipt.kind) ||
  !name.endsWith(`.${receipt.kind}`) ||
  readdirSync(directory).length !== 2
)
  throw new Error("Expected only the receipt and one named artifact");
const original = await readArtifactIdentity(join(directory, name), receipt.kind);
const result = verifyArtifact(
  receipt,
  [original],
  distributed || candidate ? "candidate" : receipt.target,
);
if (result.status !== "verified")
  throw new Error(`Verification blocked: ${result.failures.join(", ")}`);
if (distributed) {
  const installed = await readArtifactIdentity(
    distributed,
    receipt.platform === "ios" ? "ipa" : "apk",
  );
  const proof = verifyArtifact(receipt, [installed], "distributed");
  if (proof.status !== "verified")
    throw new Error(`Distribution blocked: ${proof.failures.join(", ")}`);
  assertLinks("distributed", receipt.manifest);
  console.log("[release:verify] distributed artifact SHA-256", installed.file.sha256);
} else if (receipt.target === "candidate") assertLinks("candidate", receipt.manifest);
console.log(
  "[release:verify] verified",
  distributed ? "distributed" : receipt.target,
  "receipt SHA-256",
  sha256(bytes),
);
