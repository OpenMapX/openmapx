import z from "zod/v4";
import {
  httpErrorSchema,
  json,
  okSchema,
  timestampSchema,
} from "../../services/data-manager/contracts/common";
import {
  authenticationRetryAfterHeadersSchema,
  uncachedResponseHeadersSchema,
} from "../../services/data-manager/contracts/headers";
import type { ApiOperation } from "./operation";

export const SESSION_BROWSERS = [
  "Chrome",
  "Edge",
  "Firefox",
  "Opera",
  "Safari",
  "Samsung Internet",
] as const;

/** Safari on an iPad reports the same system as on a Mac, so that answer names both. */
export const SESSION_SYSTEMS = [
  "Android",
  "ChromeOS",
  "iOS",
  "iPadOS",
  "Linux",
  "macOS",
  "macOS/iPadOS",
  "Windows",
] as const;

/** One sign-in as its owner sees it; the token, address and raw user agent stay on the server. */
export const accountSessionSchema = z.strictObject({
  id: z.string().min(1),
  /** The session that made the request. */
  current: z.boolean(),
  createdAt: timestampSchema,
  expiresAt: timestampSchema,
  openedByAdministrator: z.boolean(),
  /** Null when the browser is not recognised. */
  browser: z.enum(SESSION_BROWSERS).nullable(),
  /** Null when the operating system is not recognised. */
  system: z.enum(SESSION_SYSTEMS).nullable(),
});
export const accountSessionsSchema = z.strictObject({ sessions: z.array(accountSessionSchema) });
export const accountSessionIdParamsSchema = z.strictObject({ id: z.string().min(1) });
export type AccountSession = z.infer<typeof accountSessionSchema>;

const errors = {
  400: json(httpErrorSchema),
  401: json(httpErrorSchema),
  403: json(httpErrorSchema),
  409: json(httpErrorSchema),
  413: json(httpErrorSchema),
  415: json(httpErrorSchema),
  429: json(
    z.union([
      httpErrorSchema,
      z.strictObject({ error: z.string(), retryAfter: z.number().int().nonnegative() }),
    ]),
    authenticationRetryAfterHeadersSchema,
  ),
  500: json(httpErrorSchema),
};
const ended = { ...errors, 200: json(okSchema, uncachedResponseHeadersSchema) };

export const accountSessionOperations = {
  listAccountSessions: {
    method: "GET",
    path: "/api/me/sessions",
    auth: "session",
    responses: { ...errors, 200: json(accountSessionsSchema, uncachedResponseHeadersSchema) },
  },
  endAccountSession: {
    method: "DELETE",
    path: "/api/me/sessions/:id",
    auth: "session",
    request: { params: accountSessionIdParamsSchema },
    responses: ended,
  },
  endOtherAccountSessions: {
    method: "POST",
    path: "/api/me/sessions/end-others",
    auth: "session",
    responses: ended,
  },
} as const satisfies Record<string, ApiOperation>;
