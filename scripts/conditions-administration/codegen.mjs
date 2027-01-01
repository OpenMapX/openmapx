import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generate } from "orval";
import { collectArtifacts, writeOrCheckArtifacts as writeOrCheck } from "../codegen/artifacts.mjs";
import { createCodegenConfig } from "./codegen.config.mjs";

/** Orval makes every object open or every object closed. The publisher's answers
 * may gain fields, and its requests refuse unknown ones (see contract.mjs). */
const closeRequests = ({ filename, content }) => ({
  filename,
  content: /^models\/\w+Request\.zod\.ts$/.test(filename)
    ? content.replaceAll(/\bzod(\s*)\.object\(/g, "zod$1.strictObject(")
    : content,
});

const root = fileURLToPath(new URL("../../", import.meta.url));
const packageDirectory = join(root, "packages/core/src/conditions-administration");
const generatedDirectory = join(packageDirectory, "generated");
/**
 * @param {object} [options]
 * @param {object} [options.document] OpenAPI document to generate from instead of the pinned file.
 * @param {string} [options.inputPath]
 */
export async function generateArtifacts({
  document,
  inputPath = join(packageDirectory, "schema/admin.openapi.json"),
} = {}) {
  let inputDocument = document;
  if (!inputDocument) {
    const snapshot = await readFile(inputPath);
    if (
      createHash("sha256").update(snapshot).digest("hex") !==
      "a85ccedecdc71505cf4a946a728e2b92a27cd544f1542990f8ec350b71693d37"
    )
      throw new Error(
        "Conditions administration snapshot SHA-256 differs; review the contract and update its provenance deliberately.",
      );
    inputDocument = JSON.parse(snapshot.toString("utf8"));
  }
  const scratchRoot = join(root, ".superpowers/conditions-administration");
  await mkdir(scratchRoot, { recursive: true });
  const directory = await mkdtemp(join(scratchRoot, "generation-"));
  try {
    await cp(join(packageDirectory, "transport.ts"), join(directory, "transport.ts"));
    await generate(createCodegenConfig({ inputDocument, outputDirectory: directory }));
    const files = await collectArtifacts(join(directory, "generated"), generatedDirectory, [
      "client.ts",
      "models/instanceStatus.zod.ts",
      "models/changePreview.zod.ts",
      "models/decision.zod.ts",
    ]);
    return files.map(closeRequests);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
export function writeOrCheckArtifacts(files, options = {}) {
  return writeOrCheck(files, {
    outputDirectory: generatedDirectory,
    label: "conditions administration client",
    regenerateCommand: "pnpm conditions-administration:generate",
    ...options,
  });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.slice(2).some((argument) => argument !== "--check"))
      throw new Error("Usage: node scripts/conditions-administration/codegen.mjs [--check]");
    await writeOrCheckArtifacts(await generateArtifacts(), {
      check: process.argv.includes("--check"),
    });
    console.log("✓ Conditions administration client is current.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
