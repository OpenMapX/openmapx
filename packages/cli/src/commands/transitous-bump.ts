import { createInterface } from "node:readline/promises";
import { readCatalogPinSet } from "@openmapx/core/catalog-pins";
import {
  DEFAULT_CATALOG_BRANCH,
  transitBumpResultSchema,
} from "@openmapx/core/data-manager-contracts";
import * as dm from "@openmapx/core/data-manager-sdk";
import type { Command } from "commander";
import { cliDataManagerToken } from "../lib/data-manager-token";
import { dataManagerUrl } from "../lib/data-manager-url";
import { cliAcquisitionOptions, constrainCliDataManagerTransport } from "../lib/execution-deadline";
import { log } from "../lib/output";
import { repoPaths } from "../lib/paths";

async function promptConfirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    log.err("Refusing to bump non-interactively. Re-run with --yes to skip confirmation.");
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

export async function proposeReviewedCatalog(branch: string) {
  const transport = constrainCliDataManagerTransport(
    dm.createDataManagerTransport({
      ...cliAcquisitionOptions(),
      baseUrl: dataManagerUrl(),
      authToken: cliDataManagerToken(),
    }),
  );
  return transitBumpResultSchema.parse(
    dm.unwrapDataManagerResponse(await dm.proposeTransitBump({ branch }, { transport })),
  );
}

export function registerTransitousCommands(program: Command): void {
  const transitous = program.command("transitous").description("Manage the Transitous catalog pin");

  transitous
    .command("bump")
    .description("Create a paired Transitous/GBFS proposal through the installed Data Manager")
    .option("--yes", "Skip the interactive confirmation prompt", false)
    .option(
      "--branch <name>",
      `Branch to track (default: ${DEFAULT_CATALOG_BRANCH})`,
      DEFAULT_CATALOG_BRANCH,
    )
    .action(async (options: { yes: boolean; branch: string }) => {
      if (
        !options.yes &&
        !(await promptConfirm("Create a paired catalog proposal for review? [y/N]"))
      )
        return;
      const proposal = await proposeReviewedCatalog(options.branch);
      if (!proposal.unchanged) {
        log.ok(`Proposal created: ${proposal.proposalId}`);
        log.info(`Transitous: ${proposal.ref}`);
        log.dim(
          "Review the complete Transitous/GBFS diff in Admin → Transit, then validate the inactive MOTIS slot before activation.",
        );
      }
    });

  transitous
    .command("show")
    .description("Print the active paired Transitous/GBFS pin generation")
    .action(() => {
      const paths = repoPaths();
      const pins = readCatalogPinSet(paths.root);
      if (!pins) {
        log.warn("Paired catalog pins are not initialized; run the managed bump workflow");
        return;
      }
      console.log(JSON.stringify(pins, null, 2));
    });
}
