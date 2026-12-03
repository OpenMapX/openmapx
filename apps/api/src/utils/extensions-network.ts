import { BlockList, isIP } from "node:net";
import { services as coreServices } from "@openmapx/core/server";
import type { FastifyInstance } from "fastify";

/**
 * Whether a socket peer lies in the subnet of the network the API shares with
 * community containers granted `reachable-by-platform`. The render that gives
 * the network its subnet writes the same value into this service's
 * environment, so the two never differ. IPv4-mapped IPv6 addresses match as
 * their IPv4 address.
 */
export function extensionsNetworkPeer(
  env: Record<string, string | undefined> = process.env,
): (address: string | undefined) => boolean {
  const subnetText = coreServices.readExtensionsSubnet(env);
  const subnet = coreServices.parseIpv4Cidr(subnetText) as coreServices.Ipv4Cidr;
  const list = new BlockList();
  list.addSubnet(subnetText.split("/")[0] ?? "", subnet.prefix, "ipv4");
  return (address) => {
    const family = address === undefined ? 0 : isIP(address);
    if (address === undefined || family === 0) return false;
    return list.check(address, family === 6 ? "ipv6" : "ipv4");
  };
}

/**
 * Hides a plugin's routes from community containers: a request whose direct
 * peer lies in the extensions network is answered as if no route matched.
 * For routes without authentication of their own, which rely on the API being
 * reachable only by the platform's services; a community container granted
 * `reachable-by-platform` reaches the API directly.
 */
export function refuseExtensionsNetworkPeers(
  // biome-ignore lint/suspicious/noExplicitAny: accept any Fastify logger variant
  fastify: FastifyInstance<any, any, any, any>,
  env: Record<string, string | undefined> = process.env,
): void {
  const fromExtensions = extensionsNetworkPeer(env);
  fastify.addHook("onRequest", async (request, reply) => {
    // The socket peer, never a forwarded address a client can choose.
    if (fromExtensions(request.socket?.remoteAddress)) return reply.callNotFound();
  });
}
