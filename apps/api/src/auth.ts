import { i18n } from "@better-auth/i18n";
import { oauthProvider } from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import { envString } from "@openmapx/core/server-env";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthMiddleware, isAPIError } from "better-auth/api";
import { admin, customSession, emailOTP, jwt, oneTimeToken, twoFactor } from "better-auth/plugins";
import { emailHarmony } from "better-auth-harmony";
import {
  allEmailSignIn,
  emailForget,
  emailSendVerification,
} from "better-auth-harmony/email/matchers";
import { eq } from "drizzle-orm";
import { recordAccountMutationFailure } from "./account/account-context";
import {
  capturedAccountPasswordLink,
  capturedMailLocale,
  enqueueCapturedAccountMail,
  isAccountSetupInvitation,
} from "./account/account-mail-capture";
import {
  endImpersonationsWithSession,
  endOtherSessionsAfterPasswordChange,
  limitImpersonatedSession,
  type PasswordChangeCtx,
  requireImpersonatorSession,
} from "./account/account-sessions";
import { type AuthDatabase, currentAuthDatabase } from "./account/auth-database";
import { createAuthRuntime } from "./account/auth-runtime";
import {
  type EmailChangeNoticeCtx,
  isReservedInvalidAddress,
  mailLocale,
  notifyPreviousAddressOfEmailChange,
  refuseSecondProviderIdentity,
} from "./account/credential-change-policy";
import { applyPasswordVerificationPolicy } from "./account/password-verification-policy";
import { shareGenericOAuthProviders } from "./account/shared-oauth-providers";
import { emailCodeOptions, verificationIdentifierStorage } from "./account/verification-secrets";
import { schemaIndexes } from "./auth/schema-indexes-plugin";
import { AUTH_CLIENT_ADDRESS_HEADER } from "./auth-client-address";
import {
  exchangeMapillaryAuthorizationCode,
  fetchMapillaryUserInfo,
  fetchOsmUserDetails,
} from "./auth-provider-http";
import { resolveBetterAuthSecret } from "./auth-secret";
import { adminAuditLog, user as userTable } from "./db/schema";
import { managedOAuthProviderOptions } from "./managed-oauth-provider";
import { recordDataDisclosureBestEffort } from "./privacy/disclosures.js";
import { recordSessionFromAuthContext } from "./privacy/session-assurance.js";
import { processLogger } from "./process-logger";
import { userErasureHooks } from "./services/user-erasure";
import { actorUserIdOrNull } from "./utils/actor";
import { type AdminAuditCtx, handleAdminAuditEvent } from "./utils/auth-audit-hook";
import { safeAuthEndpointErrorEvent } from "./utils/auth-error-log";
import { configuredTrustedWebOrigins } from "./utils/csrf.js";
import { sendAuthMail } from "./utils/email";
import {
  emailOtpEmail,
  resetPasswordEmail,
  setupPasswordEmail,
  verifyEmailEmail,
} from "./utils/emailTemplates";
import { getOsmConfig } from "./utils/osm-config";
import { createProviderAvatarSync } from "./utils/provider-avatar";
import { projectSessionPayload } from "./utils/session-projection";

const secret = resolveBetterAuthSecret();

async function fetchProviderImage(
  providerId: string,
  accessToken: string,
): Promise<string | undefined> {
  try {
    if (providerId === "openstreetmap") {
      const user = await fetchOsmUserDetails(
        getOsmConfig().apiUrl("api/0.6/user/details.json"),
        accessToken,
      );
      return user.img?.href;
    }
    // Mapillary v4 API does not expose user profile pictures
  } catch {
    // Ignore fetch errors
  }
  return undefined;
}

/**
 * Avatar sync for linked providers. The stored `account.accessToken` is
 * ciphertext once `account.encryptOAuthTokens` is on, so the usable token is
 * resolved through Better Auth's public server API instead of the column. That
 * call can refresh and persist the account, which re-enters the update hook —
 * the sync's own guard absorbs that.
 */
const providerAvatarSync = createProviderAvatarSync({
  async resolveAccessToken(accountId, userId) {
    try {
      const result = await auth.api.getAccessToken({ body: { accountId, userId } });
      return result.accessToken ?? undefined;
    } catch {
      // Revoked, unrefreshable, or undecryptable. The person simply relinks.
      return undefined;
    }
  },
  fetchProviderImage,
  async getCurrentImage(userId) {
    const [currentUser] = await currentAuthDatabase()
      .select({ image: userTable.image })
      .from(userTable)
      .where(eq(userTable.id, userId));
    return currentUser?.image;
  },
  async setUserImage(userId, image) {
    await currentAuthDatabase().update(userTable).set({ image }).where(eq(userTable.id, userId));
  },
});

// Built once per process: every auth instance shares these providers, so OSM
// discovery is not repeated for each instance (see shareGenericOAuthProviders).
const oauthProviders = shareGenericOAuthProviders({
  config: [
    {
      providerId: "openstreetmap",
      discoveryUrl: getOsmConfig().discoveryUrl,
      // Keep the core OAuth endpoints available when OSM discovery is
      // temporarily unreachable. Profile identity is still proven by the
      // access token against OSM's user-details API.
      authorizationUrl: getOsmConfig().webUrl("oauth2/authorize"),
      tokenUrl: getOsmConfig().webUrl("oauth2/token"),
      // The profile comes from OSM's authenticated user-details endpoint,
      // not from Better Auth's local user mapping. Pin its immutable OSM
      // numeric ID explicitly so the 1.7 account subject cannot drift.
      accountSubject: ({ profile }) => String(profile.id),
      clientId: envString("OSM_CLIENT_ID", ""),
      clientSecret: envString("OSM_CLIENT_SECRET", ""),
      // Ordinary sign-in stays minimal. Contribution write scopes are
      // requested incrementally, only when someone starts contributing.
      scopes: ["openid", "read_prefs"],
      pkce: true,
      async getUserInfo({ accessToken }) {
        const osm = await fetchOsmUserDetails(
          getOsmConfig().apiUrl("api/0.6/user/details.json"),
          accessToken,
        );
        return {
          id: String(osm.id),
          name: osm.display_name,
          email: `${osm.id}@osm.invalid`,
          emailVerified: false,
          image: osm.img?.href,
        };
      },
    },
    {
      providerId: "mapillary",
      authorizationUrl: "https://www.mapillary.com/connect",
      tokenUrl: "https://graph.mapillary.com/token",
      clientId: envString("MAPILLARY_CLIENT_ID", ""),
      clientSecret: envString("MAPILLARY_CLIENT_SECRET", ""),
      scopes: ["read"],
      async getToken({ code, redirectURI }) {
        const token = await exchangeMapillaryAuthorizationCode({
          code,
          redirectUri: redirectURI,
          clientId: envString("MAPILLARY_CLIENT_ID", ""),
          clientSecret: envString("MAPILLARY_CLIENT_SECRET", ""),
        });
        return {
          accessToken: token.accessToken,
          tokenType: token.tokenType,
          accessTokenExpiresAt: new Date(Date.now() + token.expiresInSeconds * 1000),
        };
      },
      async getUserInfo({ accessToken }) {
        const data = await fetchMapillaryUserInfo(accessToken);
        return {
          id: data.id,
          name: data.username,
          email: `${data.id}@mapillary.invalid`,
          emailVerified: false,
        };
      },
    },
  ],
});

function createPolicyAuth(
  policy: import("@openmapx/core/api-contracts").AuthPolicySnapshot,
  database: AuthDatabase,
) {
  const passwordPolicy = applyPasswordVerificationPolicy(policy);
  const authOptions = {
    database: drizzleAdapter(database, {
      provider: "pg",
    }),
    baseURL: envString("BETTER_AUTH_URL", "http://localhost:3001"),
    secret,
    // Web origins only. The installed app never receives a Better Auth redirect:
    // `/mobile-auth` sends it a PKCE-bound code on a verified link of this web
    // origin instead of a session, so no app scheme belongs in this list.
    trustedOrigins: configuredTrustedWebOrigins(),
    appName: "OpenMapX",
    // The bridge sets this header from Fastify's proxy-trust rule; Better
    // Auth's own reading of `X-Forwarded-For` would trust any direct peer.
    advanced: { ipAddress: { ipAddressHeaders: [AUTH_CLIENT_ADDRESS_HEADER] } },
    onAPIError: {
      // Where a provider returns to when its attempt is no longer known.
      errorURL: `${configuredTrustedWebOrigins()[0]}/`,
      // better-auth answers an error inside an endpoint with a response of its
      // own, a bare 500 for a database error. The account mutation around a
      // deletion still needs that error to recognise an extension's refusing
      // key, so it is kept for it. Setting this replaces better-auth's own log
      // line, which would write the raw error; the bounded event keeps what it
      // logged, unexpected failures, without their content.
      onError(error) {
        recordAccountMutationFailure(error);
        if (!isAPIError(error) || error.status === "INTERNAL_SERVER_ERROR")
          processLogger.error(safeAuthEndpointErrorEvent(error), "Auth endpoint failed");
      },
    },
    user: {
      deleteUser: {
        enabled: true,
      },
    },
    emailAndPassword: {
      enabled: true,
      autoSignIn: false,
      requireEmailVerification: policy.emailVerificationRequired,
      minPasswordLength: policy.passwordMinLength,
      maxPasswordLength: 128,
      revokeSessionsOnPasswordReset: true,
      async onPasswordReset({ user }) {
        await currentAuthDatabase()
          .insert(adminAuditLog)
          .values({
            actorUserId: null,
            targetType: "user",
            targetId: user.id,
            targetUserId: actorUserIdOrNull(user.id),
            action: "user.password.reset",
            details: { channel: "email" },
          });
      },
      async sendResetPassword({ user, url, token }, request) {
        const locale = capturedMailLocale() ?? mailLocale(request?.headers);
        const link = capturedAccountPasswordLink(token) ?? url;
        const mail = isAccountSetupInvitation()
          ? setupPasswordEmail(link, locale)
          : resetPasswordEmail(link, locale);
        const message = {
          to: user.email,
          ...mail,
          disclosure: { userId: user.id, operationCode: "auth.reset-password.email" },
        };
        if (!(await enqueueCapturedAccountMail(message))) await sendAuthMail(message);
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      // One hour, which the confirmation mail names.
      expiresIn: 3600,
      autoSignInAfterVerification: true,
      async sendVerificationEmail({ user, url }, request) {
        const mail = verifyEmailEmail(url, capturedMailLocale() ?? mailLocale(request?.headers));
        const message = {
          to: user.email,
          ...mail,
          disclosure: { userId: user.id, operationCode: "auth.verify-email.email" },
        };
        if (await enqueueCapturedAccountMail(message)) return;
        // Better Auth asks for this mail after every sign-up, also after one
        // through a provider that hands out no address.
        if (!isReservedInvalidAddress(user.email)) await sendAuthMail(message);
      },
    },
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: ["openstreetmap", "mapillary"],
        allowDifferentEmails: true,
      },
      // Provider access/refresh tokens are encrypted at rest with the deployment
      // auth secret. Contribution editing stores elevated OSM write scopes on
      // this same account row, so a database disclosure must not hand out
      // usable write tokens. Nothing may read the column directly afterwards —
      // see `providerAvatarSync` and `OsmAccountService`.
      encryptOAuthTokens: true,
    },
    verification: { storeIdentifier: verificationIdentifierStorage },
    session: {
      expiresIn: policy.sessionDurationHours * 3600,
      disableSessionRefresh: true,
      cookieCache: { enabled: false },
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session, context) => {
            await passwordPolicy.sessionHooks.create.before(session, context);
            return limitImpersonatedSession(session, context);
          },
          // This hook runs after Better Auth has created the usable session. It
          // intentionally records nothing for unrecognised endpoints.
          after: async (createdSession, context) => {
            await requireImpersonatorSession(createdSession, context);
            await recordSessionFromAuthContext(createdSession, context, currentAuthDatabase());
          },
        },
        delete: { after: (ended) => endImpersonationsWithSession(ended) },
      },
      user: {
        ...passwordPolicy.userHooks,
        delete: userErasureHooks,
      },
      account: {
        create: {
          before: (account) => refuseSecondProviderIdentity(account),
          after: async (account) => {
            await providerAvatarSync.onAccountCreated(
              account.id,
              account.providerId,
              account.userId,
            );
            // An external provider exchange has completed by the time Better
            // Auth persists its account row.  Record only the provider and the
            // stable account operation; OAuth tokens, profile payloads and
            // redirect/callback values never enter the disclosure ledger.
            const recipient =
              account.providerId === "openstreetmap" || account.providerId === "mapillary"
                ? account.providerId
                : null;
            if (recipient) {
              await recordDataDisclosureBestEffort({
                userId: account.userId,
                occurredAt: new Date(),
                recipientId: recipient,
                operationCode: "auth.account.link",
                categoryCode: "auth-accounts",
                purposeCode: "authentication",
                legalBasisCode: "contract",
                idempotencyKey: `auth-account-${account.id}`,
              });
            }
          },
        },
        update: {
          after: async (account) => {
            // Better Auth updates the account on each OAuth sign-in and token
            // refresh; re-read the picture so a changed provider avatar follows.
            await providerAvatarSync.onAccountUpdated(
              account.id,
              account.providerId,
              account.userId,
            );
          },
        },
      },
    },
    hooks: {
      before: passwordPolicy.before,
      // Better Auth and its plugins handle these endpoints internally, so the
      // after hook is where their results can be observed.
      after: createAuthMiddleware(async (ctx) => {
        await handleAdminAuditEvent(ctx as unknown as AdminAuditCtx);
        await endOtherSessionsAfterPasswordChange(ctx as unknown as PasswordChangeCtx);
        await notifyPreviousAddressOfEmailChange(ctx as unknown as EmailChangeNoticeCtx);
      }),
    },
    plugins: [
      i18n({
        defaultLocale: "en",
        detection: ["cookie", "header"],
        localeCookie: "NEXT_LOCALE",
        translations: {
          de: {
            // Base error codes
            USER_NOT_FOUND: "Benutzer nicht gefunden",
            FAILED_TO_CREATE_USER: "Benutzer konnte nicht erstellt werden",
            FAILED_TO_CREATE_SESSION: "Sitzung konnte nicht erstellt werden",
            FAILED_TO_UPDATE_USER: "Benutzer konnte nicht aktualisiert werden",
            FAILED_TO_GET_SESSION: "Sitzung konnte nicht abgerufen werden",
            INVALID_PASSWORD: "Ungültiges Passwort",
            INVALID_EMAIL: "Ungültige E-Mail-Adresse",
            INVALID_EMAIL_OR_PASSWORD: "Ungültige E-Mail oder Passwort",
            INVALID_USER: "Ungültiger Benutzer",
            SOCIAL_ACCOUNT_ALREADY_LINKED: "Social-Konto ist bereits verknüpft",
            PROVIDER_NOT_FOUND: "Anbieter nicht gefunden",
            INVALID_TOKEN: "Ungültiger Token",
            TOKEN_EXPIRED: "Token abgelaufen",
            ID_TOKEN_NOT_SUPPORTED: "ID-Token wird nicht unterstützt",
            FAILED_TO_GET_USER_INFO: "Benutzerinformationen konnten nicht abgerufen werden",
            USER_EMAIL_NOT_FOUND: "E-Mail-Adresse des Benutzers nicht gefunden",
            EMAIL_NOT_VERIFIED: "E-Mail-Adresse nicht bestätigt",
            PASSWORD_TOO_SHORT: "Passwort zu kurz",
            PASSWORD_TOO_LONG: "Passwort zu lang",
            USER_ALREADY_EXISTS: "Benutzer existiert bereits.",
            USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL:
              "Benutzer existiert bereits. Verwenden Sie eine andere E-Mail-Adresse.",
            EMAIL_CAN_NOT_BE_UPDATED: "E-Mail-Adresse kann nicht geändert werden",
            CREDENTIAL_ACCOUNT_NOT_FOUND: "Anmeldekonto nicht gefunden",
            SESSION_EXPIRED: "Sitzung abgelaufen. Melden Sie sich erneut an.",
            FAILED_TO_UNLINK_LAST_ACCOUNT: "Letztes Konto kann nicht getrennt werden",
            ACCOUNT_NOT_FOUND: "Konto nicht gefunden",
            USER_ALREADY_HAS_PASSWORD:
              "Benutzer hat bereits ein Passwort. Geben Sie dieses an, um das Konto zu löschen.",
            EMAIL_ALREADY_VERIFIED: "E-Mail-Adresse ist bereits bestätigt",
            EMAIL_MISMATCH: "E-Mail-Adressen stimmen nicht überein",
            SESSION_NOT_FRESH: "Sitzung ist nicht aktuell",
            LINKED_ACCOUNT_ALREADY_EXISTS: "Verknüpftes Konto existiert bereits",
            PASSWORD_ALREADY_SET: "Benutzer hat bereits ein Passwort",
            VALIDATION_ERROR: "Validierungsfehler",
            MISSING_FIELD: "Feld ist erforderlich",

            // Email OTP
            OTP_EXPIRED: "Code abgelaufen",
            INVALID_OTP: "Ungültiger Code",
            TOO_MANY_ATTEMPTS: "Zu viele Versuche",

            // Two-factor
            OTP_NOT_ENABLED: "OTP nicht aktiviert",
            OTP_HAS_EXPIRED: "OTP ist abgelaufen",
            TOTP_NOT_ENABLED: "TOTP nicht aktiviert",
            TWO_FACTOR_NOT_ENABLED: "Zwei-Faktor-Authentifizierung ist nicht aktiviert",
            BACKUP_CODES_NOT_ENABLED: "Wiederherstellungscodes sind nicht aktiviert",
            INVALID_BACKUP_CODE: "Ungültiger Wiederherstellungscode",
            INVALID_CODE: "Ungültiger Code",
            TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE:
              "Zu viele Versuche. Bitte fordern Sie einen neuen Code an.",
            INVALID_TWO_FACTOR_COOKIE: "Ungültiges Zwei-Faktor-Cookie",

            // Admin
            YOU_CANNOT_BAN_YOURSELF: "Sie können sich nicht selbst sperren",
            BANNED_USER: "Sie wurden von dieser Anwendung gesperrt",

            // Generic OAuth
            SESSION_REQUIRED: "Sitzung ist erforderlich",
          },
        },
      }),
      admin(),
      // The one mechanism by which a session established in the system browser
      // becomes a session in the WebView. Two minutes and single-use because the
      // token is in flight from the handoff exchange to the WebView, and the only
      // legitimate holder redeems it immediately. Stored hashed so a database
      // read never yields a usable token. Browsers cannot call the generate
      // endpoint: only `/mobile-auth/issue` mints a token, server-side, after
      // its origin check and with the token bound to a PKCE handoff.
      oneTimeToken({ expiresIn: 2, storeToken: "hashed", disableClientRequest: true }),
      emailHarmony({
        allowNormalizedSignin: true,
        // Every endpoint that looks up a typed address. Harmony's own list leaves
        // out new confirmation messages and password links, which would then
        // answer as sent although no account was found.
        matchers: { signIn: [allEmailSignIn, emailForget, emailSendVerification] },
      }),
      passkey({
        rpID: envString("PASSKEY_RP_ID", "localhost"),
        rpName: "OpenMapX",
        origin: process.env.PASSKEY_ORIGIN
          ? process.env.PASSKEY_ORIGIN.split(",").map((o) => o.trim())
          : ["http://localhost:3000"],
      }),
      oauthProviders,
      // Authenticator apps and backup codes only. Without `otpOptions`, Better
      // Auth also refuses to enroll emailed codes as a second factor.
      twoFactor({ issuer: "OpenMapX" }),
      emailOTP({
        ...emailCodeOptions(secret),
        async sendVerificationOTP({ email, otp, type }, ctx) {
          const mail = emailOtpEmail(otp, type, mailLocale(ctx?.headers ?? ctx?.request?.headers));
          // Email OTP can be sent during account changes before a user row is
          // available in this callback; only record it when Better Auth gives us
          // an exact subject identifier through the typed context.
          await sendAuthMail({ to: email, ...mail });
        },
        changeEmail: {
          enabled: true,
        },
      }),
      // Signs OpenID Connect tokens. No client reads a signed copy of its session.
      jwt({ disableSettingJwtHeader: true }),
      oauthProvider(managedOAuthProviderOptions),
      // After the plugins whose tables it indexes.
      schemaIndexes(),
    ],
  } satisfies BetterAuthOptions;

  /**
   * better-auth's own session endpoint returns the full stored session row. That
   * row carries the session token, the client IP address and the user agent,
   * none of which any caller reads, and the token is the value the signed
   * session cookie is built from. `customSession` replaces the endpoint's
   * response with the projection below, so those fields never leave the server.
   *
   * The options object is handed to the plugin so it keeps inferring the fields
   * the enabled plugins add to the user and session models.
   */
  return betterAuth({
    ...authOptions,
    plugins: [
      ...authOptions.plugins,
      customSession(
        async ({ user, session }) => projectSessionPayload({ user, session }),
        authOptions,
      ),
    ],
  });
}
export const { auth, withAuthOperation } = createAuthRuntime(createPolicyAuth);
