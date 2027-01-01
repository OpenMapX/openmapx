import { z } from "zod";
import { serviceContainerName } from "./core-service-ids";
import { platformServiceNetworkName } from "./extension-networks";

/** The parts of `docker compose config --format json` that connect a service to another. */
const stackModelSchema = z.object({
  services: z.record(
    z.string(),
    z.looseObject({
      depends_on: z.record(z.string(), z.unknown()).nullish(),
      networks: z.record(z.string(), z.unknown()).nullish(),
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

/**
 * Every service of the stack that may open a session in the database service
 * `databaseId`: one that waits for it, that is on the network it shares with
 * extensions, that lives in its network, or whose settings name it. Whatever
 * an extension or an overlay adds is among them, without being known here.
 */
export function databaseClients({ services }: StackModel, databaseId: string): string[] {
  // `openmapx-postgis` names the server, `openmapx-postgis-exporter` another one.
  const named = new RegExp(`(?<![\\w-])${serviceContainerName(databaseId)}(?![\\w-])`);
  const shared = platformServiceNetworkName(databaseId);
  return Object.entries(services).flatMap(([id, service]) =>
    id !== databaseId &&
    (Object.hasOwn(service.depends_on ?? {}, databaseId) ||
      Object.hasOwn(service.networks ?? {}, shared) ||
      service.network_mode === `service:${databaseId}` ||
      named.test(JSON.stringify(service)))
      ? [id]
      : [],
  );
}
