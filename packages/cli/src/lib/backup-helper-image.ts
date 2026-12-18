import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { cliProcessOptions } from "./execution-deadline";

export const BACKUP_HELPER_IMAGE_PATTERN =
  /^(?:sha256:[a-f0-9]{64}|[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64})$/;
/** The launcher or generation pins the CLI that supplies tar. */
export async function resolveBackupHelperImage(infraDir: string): Promise<string> {
  const image = process.env.OPENMAPX_LAUNCHER_IMAGE?.trim();
  if (image && BACKUP_HELPER_IMAGE_PATTERN.test(image)) return image;
  const current = services.currentConfigurationGeneration(infraDir);
  if (current) {
    const pin = services.readGenerationCliImage(infraDir, current);
    if (BACKUP_HELPER_IMAGE_PATTERN.test(pin)) return pin;
    if (pin === "local") {
      // Never pull or run a mutable tag. Resolve the checkout build once.
      const result = await execa(
        "docker",
        ["image", "inspect", "--format", "{{.Id}}", "openmapx-cli:local"],
        { ...cliProcessOptions(15000), reject: false },
      );
      if (result.exitCode === 0 && /^sha256:[a-f0-9]{64}$/.test(result.stdout.trim()))
        return result.stdout.trim();
      throw new Error(
        "Build the backup helper from this checkout with docker build -f packages/cli/Dockerfile -t openmapx-cli:local .",
      );
    }
  }
  throw new Error("No pinned helper image is available; render the stack first");
}
