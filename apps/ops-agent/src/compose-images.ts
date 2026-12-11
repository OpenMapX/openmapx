import { readFileSync } from "node:fs";
import { services } from "@openmapx/core/server";
import { parse } from "yaml";

/** Old and candidate generations may pin different tags of the registered image repository. */
export function imageNeedForReference(
  image: string,
  loaded: readonly services.LoadedService[],
): services.ImageNeed {
  if (/^sha256:[a-f0-9]{64}$/i.test(image)) return { image, credentials: "host" };
  const repository = (reference: string) =>
    (services.coordinatorPullReferenceIdentity(reference).split("@")[0] ?? "").replace(
      /:[^/:]+$/,
      "",
    );
  const matches = loaded.filter(
    (service) =>
      repository(`${service.manifest.container.image}:${service.manifest.container.tag}`) ===
      repository(image),
  );
  const service = matches.find((entry) => entry.extension) ?? matches[0];
  // An old generation can name a source this release no longer loads. It never inherits host credentials.
  if (!service) return { image, credentials: "anonymous" };
  return {
    image,
    credentials: services.pullCredentialsFor(service),
    serviceId: service.manifest.id,
    ...(service.extension ? { extensionId: service.extension.id } : {}),
  };
}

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
