import type { OAuthOptions } from "@better-auth/oauth-provider";

import { adminSignInRefusal } from "./account/admin-session-policy";

const MANAGED_SERVICE_CLIENT_REFERENCE = "openmapx-managed-services";

export const managedOAuthProviderOptions = {
  loginPage: "/auth/oidc/sign-in",
  consentPage: "/auth/oidc/consent",
  scopes: ["openid", "profile", "email"],
  clientRegistrationDefaultScopes: ["openid", "profile", "email"],
  clientReference: ({ user }) =>
    user?.role === "admin" ? MANAGED_SERVICE_CLIENT_REFERENCE : undefined,
  clientPrivileges: async ({ user, session }) => {
    if (user?.role !== "admin" || !session) return false;
    return !(await adminSignInRefusal({
      user: { role: user.role, twoFactorEnabled: Boolean(user.twoFactorEnabled) },
      session,
    }));
  },
} satisfies OAuthOptions;
