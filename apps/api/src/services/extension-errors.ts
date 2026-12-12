/**
 * What a refusal of an extension change is about, for clients that word it
 * themselves; the message stays the reason an administrator reads.
 */
export type ExtensionRefusalCode =
  /** The platform reserves the extension or component id. */
  | "EXTENSION_ID_RESERVED"
  /** The extension needs a newer platform. */
  | "EXTENSION_PLATFORM_UNSUPPORTED"
  /** The extension is delisted or flagged critical. */
  | "EXTENSION_REVOKED"
  /** Whether the extension is revoked cannot be checked right now; trying again later may succeed. */
  | "EXTENSION_REVOCATION_UNVERIFIED"
  /** The manifest contradicts itself or the repositories it names. */
  | "EXTENSION_MANIFEST_INVALID"
  /** A component, name or stored setting belongs to another extension. */
  | "EXTENSION_NAME_OWNED"
  /** A service repository breaks the rules for community services. */
  | "EXTENSION_REPOSITORY_REJECTED"
  /** An integration archive is not valid. */
  | "EXTENSION_INTEGRATION_REJECTED"
  /** Any other refusal; its message says why. */
  | "EXTENSION_REFUSED";

/** The reason given with `EXTENSION_REVOCATION_UNVERIFIED`. */
export const REVOCATION_UNVERIFIED_MESSAGE =
  "The revocation list could not be checked: neither its stored copy nor the feed could be read. Try again in a few minutes.";

/** The reason given with `EXTENSION_REVOCATION_UNVERIFIED` when an enable cannot read the stored snapshot. */
export const REVOCATION_STORE_UNREADABLE_MESSAGE =
  "The stored revocation list could not be read. Try again in a few minutes.";

/** A refusal of an extension change the admin reads as it is: its message is the reason. */
export class ExtensionPreflightError extends Error {
  override readonly name: string = "ExtensionPreflightError";
  constructor(
    message: string,
    readonly code: ExtensionRefusalCode = "EXTENSION_REFUSED",
  ) {
    super(message);
  }
}
