import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generate } from "orval";
import { collectArtifacts, writeOrCheckArtifacts as writeOrCheck } from "../codegen/artifacts.mjs";
import { createCodegenConfig } from "./codegen.config.mjs";
import { buildContract, takeKeyPatterns } from "./contract.mjs";

const MODEL = /^(\w+)\.zod\.ts$/;

/** Orval makes every object open or every object closed. The publisher's answers
 * may gain fields, and its requests refuse unknown ones (see contract.mjs). */
const closeRequests = (model, content) =>
  /(?:Request|Body)$/.test(model)
    ? content.replaceAll(/\bzod(\s*)\.object\(/g, "zod$1.strictObject(")
    : content;

/** Has each open object of a model check the names in it, as the document does. */
function checkNames(model, content, patterns) {
  const wanted = patterns.get(model.toLowerCase()) ?? [];
  let next = 0;
  const checked = content.replaceAll(/(\brecord\(\s*)zod\s*\.string\(\)/g, (written, open) => {
    const pattern = wanted[next++];
    return pattern ? `${open}zod.string().regex(new RegExp(${JSON.stringify(pattern)}))` : written;
  });
  if (next !== wanted.length)
    throw new Error(`${model} has ${next} open objects where the document has ${wanted.length}`);
  return checked;
}

/** Applies both to what Orval wrote, before it is formatted. */
async function finishModels(directory, patterns) {
  const written = await readdir(directory).catch((error) => {
    // Orval wrote nothing. What is missing is said where the files are collected.
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const filename of written) {
    const model = MODEL.exec(filename)?.[1];
    if (!model) continue;
    const path = join(directory, filename);
    const content = closeRequests(model, await readFile(path, "utf8"));
    await writeFile(path, checkNames(model, content, patterns));
  }
}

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
    const notice = await readFile(join(packageDirectory, "schema/NOTICE.md"), "utf8");
    if (!notice.includes(`\`${createHash("sha256").update(snapshot).digest("hex")}\``))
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
    const contract = buildContract(inputDocument);
    const patterns = new Map(
      Object.entries(contract.components.schemas).map(([name, schema]) => [
        name.toLowerCase(),
        takeKeyPatterns(schema),
      ]),
    );
    await generate(createCodegenConfig({ contract, outputDirectory: directory }));
    await finishModels(join(directory, "generated/models"), patterns);
    return await collectArtifacts(join(directory, "generated"), generatedDirectory, [
      "client.ts",
      "models/instanceStatus.zod.ts",
      "models/changePreview.zod.ts",
      "models/decision.zod.ts",
      "models/attempt.zod.ts",
    ]);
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
