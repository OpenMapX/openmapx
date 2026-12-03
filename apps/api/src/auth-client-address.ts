/**
 * The only header Better Auth reads a client address from. The auth bridge
 * drops any incoming copy and sets it to the address Fastify resolved with the
 * proxy-trust rule, so a peer that may not set forwarding headers (a community
 * container on the extensions network, or any untrusted direct client) cannot
 * choose the address a session records or Better Auth's rate limiter keys on.
 * Better Auth's default, `X-Forwarded-For`, is read by no one.
 */
export const AUTH_CLIENT_ADDRESS_HEADER = "x-openmapx-client-address";
