import { readFileSync } from "node:fs";
import { services } from "@openmapx/core/server";
import { parse } from "yaml";

/** Shared with the CLI, whose rollback and host attempts pull the same retained references. */
export const imageNeedForReference = services.imageNeedForReference;

/**
 * `compose up` options whose value is the next argument, never a service id.
 * The `--option=value` form needs no entry. The pull option is added where it
 * is read, named through the no-pull flag, as the pull authority gate admits
 * no other `--pull` text; this only reads a command and never issues one.
 */
const UP_OPTIONS_WITH_VALUE = [
  "--attach",
  "--exit-code-from",
  "--no-attach",
  "--scale",
  "-t",
  "--timeout",
  "--wait-timeout",
];

/** Reads the exact Compose files named by the command, including an override when present. */
export function composeImageNeeds(
  args: readonly string[],
  loaded: readonly services.LoadedService[],
): services.ImageNeed[] {
  const definitions: Parameters<typeof services.imageNeeds>[0]["services"] = {};
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== "-f") continue;
    const file = args[++index];
    if (!file) throw new Error("Compose file is unavailable");
    const compose = parse(readFileSync(file, "utf8")) as Parameters<typeof services.imageNeeds>[0];
    for (const [id, service] of Object.entries(compose.services))
      definitions[id] = { ...definitions[id], ...service };
  }
  const withValue = new Set([...UP_OPTIONS_WITH_VALUE, services.NO_PULL_FLAG.split("=")[0]]);
  const ids: string[] = [];
  for (let index = args.indexOf("up") + 1; index < args.length; index++) {
    const argument = args[index];
    if (argument && withValue.has(argument)) {
      index++;
      continue;
    }
    if (argument && !argument.startsWith("-")) ids.push(argument);
  }
  return services.imageNeeds(
    { services: definitions },
    ids.length ? ids : Object.keys(definitions),
    loaded,
    { withDependencies: !args.includes("--no-deps") },
  );
}
