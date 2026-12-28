import type { AuthPolicySnapshot } from "@openmapx/core/api-contracts";
import type { BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { configuredTrustedWebOrigins } from "../utils/csrf";
import { accountRoleSchema } from "./account-mutations";
import {
  credentialChangeDepsFor,
  enforceCredentialChangePolicy,
  isReservedInvalidAddress,
} from "./credential-change-policy";

/**
 * Better Auth routes that let a mailbox alone produce a session, or stand in
 * for an enrolled authenticator app. No client uses them. Password reset and
 * email change keep their own email-code routes, and a reset still ends at
 * the ordinary sign-in with its second factor. Email change also requires a
 * recent sign-in.
 */
const EMAIL_ONLY_SIGN_IN_PATHS = new Set([
  "/sign-in/email-otp",
  "/email-otp/send-verification-otp",
  "/email-otp/verify-email",
  "/two-factor/send-otp",
  "/two-factor/verify-otp",
]);

/**
 * Further email-code routes no client uses. The first answers whether a code
 * is right without using it up, which gives a guesser a second place to try;
 * the other is a retired alias of the reset request.
 */
const UNUSED_EMAIL_CODE_PATHS = new Set([
  "/email-otp/check-verification-otp",
  "/forget-password/email-otp",
]);

/**
 * Routes that hand out or use tokens the API keeps for itself: the linked
 * providers' access tokens, which contributions and profile pictures read
 * through a server call, and a signed copy of the session. No client uses
 * them, and an answer would put a token where page scripts can read it.
 */
const SERVER_CALL_ONLY_PATHS = new Set([
  "/get-access-token",
  "/refresh-token",
  "/account-info",
  "/token",
]);

/**
 * Routes that list or end the caller's sessions. They hand out session tokens,
 * addresses and user agents, and let an impersonating administrator sign the
 * person out without a record. `/me/sessions` takes their place.
 */
const REPLACED_SESSION_PATHS = new Set([
  "/list-sessions",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
]);

/**
 * The request field that names a new account address, per route. Provider
 * sign-in gives OpenStreetMap and Mapillary accounts `<id>@osm.invalid` and
 * `<id>@mapillary.invalid`, so nobody may claim an address in the reserved
 * `.invalid` domain directly. The refusal comes before any account lookup, so
 * it reads the same whether a placeholder account exists or not.
 */
const NEW_ADDRESS_FIELDS: Readonly<Record<string, string>> = {
  "/sign-up/email": "email",
  "/admin/create-user": "email",
  "/email-otp/request-email-change": "newEmail",
  "/email-otp/change-email": "newEmail",
  "/change-email": "newEmail",
};

/** Paths where Better Auth signs someone in on the strength of their email alone. */
const EMAIL_PROVEN_SESSION_PATHS = new Set(["/verify-email", ...EMAIL_ONLY_SIGN_IN_PATHS]);

export function applyPasswordVerificationPolicy(policy: AuthPolicySnapshot) {
  const sessionHooks = {
    create: {
      before: async (session, context) => {
        if (!context?.path || !EMAIL_PROVEN_SESSION_PATHS.has(context.path)) return;
        const owner = (await context.context.internalAdapter.findUserById(session.userId)) as {
          twoFactorEnabled?: boolean | null;
        } | null;
        if (owner && owner.twoFactorEnabled !== true) return;
        // A verification link has already verified the address by now. An
        // account with a second factor goes on to its callback, or to the web
        // app where it can sign in, without a session; the link's callback has
        // passed Better Auth's origin check.
        if (context.path === "/verify-email" && owner) {
          const callbackURL = context.query?.callbackURL;
          throw context.redirect(
            typeof callbackURL === "string" && callbackURL
              ? callbackURL
              : `${configuredTrustedWebOrigins()[0]}/`,
          );
        }
        throw new APIError("FORBIDDEN", {
          code: "TWO_FACTOR_REQUIRED",
          message: "Sign in with your password and second factor",
        });
      },
    },
  } satisfies NonNullable<BetterAuthOptions["databaseHooks"]>["session"];
  const userHooks: NonNullable<NonNullable<BetterAuthOptions["databaseHooks"]>["user"]> = {
    create: {
      before: async (user, context) => {
        const role = (user as typeof user & { role?: unknown }).role;
        if (role !== undefined && !accountRoleSchema.safeParse(role).success)
          throw new APIError("BAD_REQUEST", {
            code: "INVALID_ROLE",
            message: "Select one supported account role",
          });
        return context?.path === "/admin/create-user"
          ? { data: { ...user, emailVerified: false } }
          : undefined;
      },
    },
    update: {
      before: async (patch, context) => {
        if (context?.path !== "/email-otp/reset-password") return;
        if (Object.keys(patch).length === 1 && patch.emailVerified === true) return false;
        throw new APIError("BAD_REQUEST", {
          code: "AUTH_POLICY_INVALID",
          message: "Unexpected password reset verification change",
        });
      },
    },
  };
  const before = createAuthMiddleware(async (ctx) => {
    if (
      EMAIL_ONLY_SIGN_IN_PATHS.has(ctx.path) ||
      UNUSED_EMAIL_CODE_PATHS.has(ctx.path) ||
      REPLACED_SESSION_PATHS.has(ctx.path) ||
      (ctx.request && SERVER_CALL_ONLY_PATHS.has(ctx.path))
    )
      throw new APIError("NOT_FOUND", { code: "NOT_FOUND", message: "Not found" });
    const addressField = NEW_ADDRESS_FIELDS[ctx.path];
    const address = addressField ? ctx.body?.[addressField] : undefined;
    if (typeof address === "string" && isReservedInvalidAddress(address))
      throw new APIError("BAD_REQUEST", { code: "INVALID_EMAIL", message: "Invalid email" });
    if (ctx.path === "/two-factor/enable" && !policy.twoFaEnabled)
      throw new APIError("FORBIDDEN", {
        code: "TWO_FACTOR_ENROLLMENT_DISABLED",
        message: "Two-factor enrollment is disabled",
      });
    if (
      ctx.path === "/admin/create-user" &&
      typeof ctx.body?.password === "string" &&
      (ctx.body.password.length < policy.passwordMinLength || ctx.body.password.length > 128)
    )
      throw new APIError("BAD_REQUEST", {
        code: "INVALID_PASSWORD",
        message: "Password does not meet the instance policy",
      });
    await enforceCredentialChangePolicy(
      { path: ctx.path, body: ctx.body },
      credentialChangeDepsFor(ctx),
    );
  });
  return { userHooks, sessionHooks, before };
}
