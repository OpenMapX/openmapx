/** A refusal of an extension change the admin reads as it is: its message is the reason. */
export class ExtensionPreflightError extends Error {
  override readonly name = "ExtensionPreflightError";
}
