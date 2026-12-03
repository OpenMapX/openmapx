import { ApiClientError } from "@openmapx/core";

/**
 * The refusals of an extension change the platform answers with a code, and
 * the message that words each one for the reader. The platform's own text
 * then is only the detail: it names the ids, paths and rules, in English.
 */
const REFUSAL_KEYS = {
  EXTENSION_ID_RESERVED: "refusalIdReserved",
  EXTENSION_PLATFORM_UNSUPPORTED: "refusalPlatformUnsupported",
  EXTENSION_REVOKED: "refusalRevoked",
  EXTENSION_MANIFEST_INVALID: "refusalManifestInvalid",
  EXTENSION_NAME_OWNED: "refusalNameOwned",
  EXTENSION_REPOSITORY_REJECTED: "refusalRepositoryRejected",
  EXTENSION_INTEGRATION_REJECTED: "refusalIntegrationRejected",
  EXTENSION_REFUSED: "refusalOther",
  EXTENSION_REVIEW_PROBLEMS: "cannotInstallTitle",
  EXTENSION_REVIEW_STALE: "refusalReviewStale",
  INVALID_EXTENSION_SETTING: "refusalInvalidSetting",
} as const;

type RefusalCode = keyof typeof REFUSAL_KEYS;
export type ExtensionRefusalMessage = (typeof REFUSAL_KEYS)[RefusalCode];

/** Codes whose platform text adds nothing the reader can use beside the message. */
const WITHOUT_DETAIL: ReadonlySet<RefusalCode> = new Set(["EXTENSION_REVIEW_STALE"]);

export interface ExtensionRefusal {
  message: ExtensionRefusalMessage;
  /** The platform's reason, one entry per problem it names. */
  detail: string[];
}

/** The coded refusal a failed extension request carries, or null for any other failure. */
export function extensionRefusal(error: unknown): ExtensionRefusal | null {
  const cause = error instanceof ApiClientError ? error : (error as { cause?: unknown })?.cause;
  if (!(cause instanceof ApiClientError) || cause.status !== 400) return null;
  const payload = cause.payload as { code?: unknown; error?: unknown } | null;
  const code = payload?.code;
  if (typeof code !== "string" || !Object.hasOwn(REFUSAL_KEYS, code)) return null;
  const known = code as RefusalCode;
  const text = typeof payload?.error === "string" ? payload.error : "";
  return {
    message: REFUSAL_KEYS[known],
    detail: WITHOUT_DETAIL.has(known) || !text ? [] : refusalProblems(text),
  };
}

/**
 * A rejected repository or archive names each of its problems after a colon,
 * separated by "; "; they read better as a list.
 */
function refusalProblems(text: string): string[] {
  const rejected = /^([\s\S]*? was rejected): ([\s\S]+)$/.exec(text);
  if (!rejected?.[2]) return text.split("; ");
  return [`${rejected[1]}:`, ...rejected[2].split("; ")];
}
