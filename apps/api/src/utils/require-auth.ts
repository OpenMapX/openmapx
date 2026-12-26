import { httpError } from "@openmapx/integration-framework";
import { fromNodeHeaders } from "better-auth/node";
import type { FastifyRequest } from "fastify";
import { auth } from "../auth";

type AuthSession = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

declare module "fastify" {
  interface FastifyRequest {
    userId?: string;
    authSession?: AuthSession;
  }
}

/**
 * Resolve the authenticated session, or throw a 401 that Fastify's error
 * handler turns into the response. Throwing (rather than sending + returning a
 * nullable) means a caller cannot forget to `return reply` after a failed
 * check — the request can never fall through to a second send.
 */
async function requireSession(request: FastifyRequest): Promise<AuthSession> {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
  if (!session) throw httpError(401, "Authentication required");
  const expected = request.headers["x-openmapx-expected-user"];
  if (expected !== undefined && expected !== session.user.id)
    throw httpError(401, "Session changed");
  return session;
}

/** Resolve the authenticated user id, or throw a 401. */
export async function requireAuth(request: FastifyRequest): Promise<string> {
  return (await requireSession(request)).user.id;
}

/**
 * onRequest hook that authenticates the request and stashes its session, so the
 * routes in a plugin can't individually forget the check (a missed opener would
 * otherwise serve another user's data with no compile error). It runs before the
 * body is read, so a caller without a session never has one buffered. Mirrors
 * the admin routes' requireAdmin hook + getAdminSession accessor.
 */
export async function requireAuthHook(request: FastifyRequest): Promise<void> {
  request.authSession = await requireSession(request);
  request.userId = request.authSession.user.id;
}

/** Read the user id set by {@link requireAuthHook}. Throws if the hook is unwired. */
export function getUserId(request: FastifyRequest): string {
  if (!request.userId) throw new Error("userId not set — missing requireAuth onRequest hook?");
  return request.userId;
}

/** Read the session set by {@link requireAuthHook}. Throws if the hook is unwired. */
export function getAuthSession(request: FastifyRequest): AuthSession {
  if (!request.authSession)
    throw new Error("authSession not set — missing requireAuth onRequest hook?");
  return request.authSession;
}
