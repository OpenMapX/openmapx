import { createHash, createHmac } from "node:crypto";
import { and, eq, like, or, type SQL } from "drizzle-orm";
import { verification } from "../db/schema";

/**
 * Emailed codes reset a password or confirm a new address. Three wrong
 * entries use a code up, but anyone can request the next one for an address
 * they do not own, and the request limits count one client, not one account.
 * Capping attempts per account instead would let a stranger lock its owner
 * out of recovery. So the code itself has to withstand guessing from many
 * addresses: twelve digits leave a trillion possibilities.
 */
const EMAIL_CODE_LENGTH = 12;

/** The identifier prefix Better Auth gives a password link. */
const PASSWORD_LINK_PREFIX = "reset-password:";
/**
 * Better Auth also looks a presented token up unhashed, so that links issued
 * before hashing keep working. A stored value under its own prefix could then
 * be presented as a token; under this one it never matches.
 */
const STORED_PASSWORD_LINK_PREFIX = "password-link-sha256:";

/**
 * How emailed codes are generated and stored. A code has too few digits for a
 * plain hash to hide it from someone who can read the database, so the hash is
 * keyed with the server secret.
 */
export function emailCodeOptions(secret: string) {
  return {
    otpLength: EMAIL_CODE_LENGTH,
    storeOTP: {
      hash: async (code: string) =>
        createHmac("sha256", secret).update(`email-code:${code}`).digest("base64url"),
    },
  };
}

/** How verification identifiers are stored; only password links carry a secret in theirs. */
export const verificationIdentifierStorage = {
  default: "plain" as const,
  overrides: {
    [PASSWORD_LINK_PREFIX]: {
      hash: async (identifier: string) =>
        STORED_PASSWORD_LINK_PREFIX + createHash("sha256").update(identifier).digest("base64url"),
    },
  },
};

/** Matches the password links issued to one account, hashed or from before hashing. */
export function passwordLinksOf(userId: string): SQL | undefined {
  return and(
    eq(verification.value, userId),
    or(
      like(verification.identifier, `${STORED_PASSWORD_LINK_PREFIX}%`),
      like(verification.identifier, `${PASSWORD_LINK_PREFIX}%`),
    ),
  );
}
