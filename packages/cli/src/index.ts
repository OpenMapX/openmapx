#!/usr/bin/env -S node --experimental-strip-types --no-warnings
import { installServerDispatchGuard } from "@openmapx/core/http/server-dispatch";
import { services as coreServices } from "@openmapx/core/server";
import { Command } from "commander";
import { registerAttentionCommand } from "./commands/attention";
import { registerBackupCommands } from "./commands/backup";
import { registerCacheCommands } from "./commands/cache";
import { registerCheckCommand } from "./commands/check";
import { registerComposeCommands } from "./commands/compose";
import { registerControlCommands } from "./commands/control";
import { registerDataCommands } from "./commands/data";
import { registerExtCommands } from "./commands/ext";
import { registerInitCommand } from "./commands/init";
import { registerIntegrationsCommands } from "./commands/integrations";
import { registerLauncherCommands } from "./commands/launcher";
import { registerReleaseCommands } from "./commands/release";
import { registerServicesCommands } from "./commands/services";
import { registerSystemCommands } from "./commands/system";
import { registerTransitousCommands } from "./commands/transitous-bump";
import { registerUpdateCommands } from "./commands/update";
import { registerUsersCommands } from "./commands/users";
import { fixedCliCommandExitCode } from "./lib/control-context";
import { assertCliExecutionAvailable, withCliExecutionDeadline } from "./lib/execution-deadline";
import { loadInfraEnv } from "./lib/infra-env";
import { assertSupportedLauncherVersion } from "./lib/launcher-reexec";
import { installOpenUpdateGuard } from "./lib/open-update-guard";
import { log } from "./lib/output";

installServerDispatchGuard();

// Mirror Docker Compose's behaviour: auto-load infra/docker/.env so that
// `--domain` and `SERVICE_<ID>_<KEY>` overrides resolve consistently between
// `pnpm openmapx compose render` (CLI) and `docker compose up` (compose).

const program = new Command();

program
  .name("openmapx")
  .description(
    "OpenMapX self-hosting CLI — manages services, integrations, compose, data, and repos",
  )
  .version("1.0.0");

registerServicesCommands(program);
registerUpdateCommands(program);
registerSystemCommands(program);
registerIntegrationsCommands(program);
registerComposeCommands(program);
registerControlCommands(program);
registerDataCommands(program);
registerExtCommands(program);
registerBackupCommands(program);
registerUsersCommands(program);
registerCheckCommand(program);
registerAttentionCommand(program);
registerCacheCommands(program);
registerTransitousCommands(program);
registerReleaseCommands(program);
registerLauncherCommands(program);
registerInitCommand(program);

try {
  await withCliExecutionDeadline(process.argv.slice(2), async () => {
    loadInfraEnv();
    program.hook("preAction", (_command, action) => {
      // `launcher` stays available under any launcher: it is how one replaces it.
      if (action.parent?.name() !== "launcher") {
        try {
          assertSupportedLauncherVersion();
        } catch (error) {
          action.error((error as Error).message);
        }
      }
      assertCliExecutionAvailable();
    });
    installOpenUpdateGuard(program);
    await program.parseAsync(process.argv);
  });
} catch (error) {
  if (!process.env.OPENMAPX_CONTROL_CHILD) {
    if (error instanceof coreServices.CommunityServiceRecordsError) {
      log.err(error.message);
      process.exitCode = 1;
    } else throw error;
  } else {
    // The control context has already retained its actual disposition and closed
    // local handles. Avoid forwarding exception paths/stacks to public job logs.
    process.stderr.write("Fixed CLI command failed; inspect the original operation status.\n");
    process.exitCode = fixedCliCommandExitCode(error) ?? 1;
  }
}
