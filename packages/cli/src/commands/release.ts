import type { Command } from "commander";
import { isDigestImage, pullReleaseImage, resolveConfiguredRelease } from "../lib/launcher-reexec";
import { log } from "../lib/output";

export function registerReleaseCommands(program: Command): void {
  const release = program.command("release").description("Resolve OpenMapX releases");

  release
    .command("cli-image <selector>")
    .description(
      "Resolve a release, pull its ops-agent image by digest and print it with the release's canonical manifest digest",
    )
    .action(async (selector: string) => {
      try {
        process.stderr.write(`Resolving the release ${selector}\n`);
        const resolved = await resolveConfiguredRelease(selector);
        const image = resolved.manifest.images["ops-agent"];
        if (!isDigestImage(image))
          throw new Error(`The release's ops-agent image is not named by its digest: ${image}`);
        process.stderr.write(`Pulling ${image}\n`);
        await pullReleaseImage(image);
        // The launcher reads this last line; its form is part of launcher interface version 1.
        process.stdout.write(`${image} ${resolved.manifestDigest}\n`);
      } catch (error) {
        log.err((error as Error).message);
        process.exitCode = 1;
      }
    });
}
