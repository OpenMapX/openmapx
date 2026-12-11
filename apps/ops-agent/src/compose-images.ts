import { readFileSync } from "node:fs";
import { services } from "@openmapx/core/server";
import { parse } from "yaml";

/** Shared with the CLI, whose rollback and host attempts pull the same retained references. */
export const imageNeedForReference = services.imageNeedForReference;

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
  const ids: string[] = [];
  for (let index = args.indexOf("up") + 1; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--wait-timeout") {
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
