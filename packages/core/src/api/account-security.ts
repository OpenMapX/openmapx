/** The API refuses the action until the session has a recent interactive sign-in. */
export const FRESH_SIGN_IN_REQUIRED = "FRESH_SIGN_IN_REQUIRED";

/** The API refuses administration until the account signs in with its second factor. */
export const TWO_FACTOR_REQUIRED = "TWO_FACTOR_REQUIRED";

/** The API refuses credential changes from an administrator impersonation session. */
export const IMPERSONATION_NOT_ALLOWED = "IMPERSONATION_NOT_ALLOWED";
