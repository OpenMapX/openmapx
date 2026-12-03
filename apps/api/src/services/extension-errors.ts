/**
 * What a refusal of an extension change is about, for clients that word it
 * themselves; the message stays the reason an administrator reads.
 */
export type ExtensionRefusalCode =
  /** The extension id is a fixed path of the admin API. */
  | "EXTENSION_ID_RESERVED"
  /** The extension needs a newer platform. */
  | "EXTENSION_PLATFORM_UNSUPPORTED"
  /** The extension is delisted or flagged critical. */
  | "EXTENSION_REVOKED"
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
