import { z } from "zod";
import { serviceContainerName } from "./core-service-ids";
import { platformServiceNetworkName } from "./extension-networks";

const networkSchema = z.looseObject({
  aliases: z.array(z.string().min(1)).nullish(),
  ipv4_address: z.string().min(1).nullish(),
  ipv6_address: z.string().min(1).nullish(),
});

/** The parts of `docker compose config --format json` that connect a service to another. */
const stackModelSchema = z.object({
  services: z.record(
    z.string(),
    z.looseObject({
      depends_on: z.record(z.string(), z.unknown()).nullish(),
      container_name: z.string().min(1).nullish(),
      networks: z.record(z.string(), networkSchema.nullish()).nullish(),
      network_mode: z.string().nullish(),
    }),
  ),
});
export type StackModel = z.infer<typeof stackModelSchema>;

/**
 * The stack as Compose resolves it from the generated file and every overlay.
 * Throws on output nobody can read: taken for a stack without clients, it
 * would leave them running.
 */
export function parseStackModel(output: string): StackModel {
  try {
    return stackModelSchema.parse(JSON.parse(output));
  } catch {
    throw new Error("The services of this stack could not be read from Docker Compose");
  }
}

function hostPattern(names: string[]): RegExp {
  // Match a host in a DSN or command, without taking "postgis-exporter" for "postgis".
  const hosts = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(?<![\\w-])(?:${hosts.join("|")})(?![\\w-])`, "i");
}

/** A sidecar may resolve names through another service's network namespace. */
function networkNames(services: StackModel["services"], id: string): string[] {
  const seen = new Set<string>();
  while (true) {
    if (seen.has(id)) throw new Error("Circular network namespace in Docker Compose");
    seen.add(id);
    const service = services[id];
    const mode = service?.network_mode;
    if (!mode?.startsWith("service:")) return Object.keys(service?.networks ?? { default: null });
    id = mode.slice("service:".length);
  }
}

/** Find database dependencies, extension grants and connections described by the resolved stack. */
export function databaseClients({ services }: StackModel, databaseId: string): string[] {
  const database = services[databaseId];
  const names = [databaseId, serviceContainerName(databaseId)];
  if (database?.container_name) names.push(database.container_name);
  const named = hostPattern(names);
  // Compose aliases belong to one network. An overlay may use the same
  // alias for a different database on an isolated network.
  const aliases = new Map<string, RegExp>();
  for (const [network, endpoint] of Object.entries(database?.networks ?? {})) {
    const hosts = [...(endpoint?.aliases ?? [])];
    if (endpoint?.ipv4_address) hosts.push(endpoint.ipv4_address);
    if (endpoint?.ipv6_address) hosts.push(endpoint.ipv6_address);
    if (hosts.length) aliases.set(network, hostPattern(hosts));
  }
  const shared = platformServiceNetworkName(databaseId);
  return Object.entries(services).flatMap(([id, service]) => {
    if (id === databaseId) return [];
    // Another database can run the same image, e.g. postgis/postgis.
    const { image: _image, networks: _networks, ...config } = service;
    const settings = JSON.stringify(config);
    const networks = networkNames(services, id);
    return Object.hasOwn(service.depends_on ?? {}, databaseId) ||
      service.network_mode === `service:${databaseId}` ||
      networks.includes(shared) ||
      named.test(settings) ||
      networks.some((network) => aliases.get(network)?.test(settings))
      ? [id]
      : [];
  });
}
