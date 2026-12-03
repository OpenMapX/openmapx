import { ApiClientError } from "@openmapx/core";
import { ADVISORY_KEY_PATTERN } from "@openmapx/core/api-contracts";

/**
 * The refusals of an extension change the platform answers with a code, and
 * the message that words each one for the reader. The platform's own text
 * then is only the detail: it names the ids, paths and rules, in English.
 */
const REFUSAL_KEYS = {
  EXTENSION_ID_RESERVED: "refusalIdReserved",
  EXTENSION_PLATFORM_UNSUPPORTED: "refusalPlatformUnsupported",
  EXTENSION_REVOKED: "refusalRevoked",
  EXTENSION_REVOCATION_UNVERIFIED: "refusalRevocationUnverified",
  EXTENSION_JOB_ACTIVE: "refusalJobActive",
  EXTENSION_NOT_RETAINED: "refusalNotRetained",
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
  if (!(cause instanceof ApiClientError) || ![400, 404, 409].includes(cause.status)) return null;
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

/** The refusals of enabling, disabling, uninstalling and removing data, by code. */
const LIFECYCLE_REFUSAL_KEYS = {
  EXTENSION_NOT_INSTALLED: "refusalNotInstalled",
  EXTENSION_ALREADY_ENABLED: "refusalAlreadyEnabled",
  EXTENSION_ALREADY_DISABLED: "refusalAlreadyDisabled",
  EXTENSION_PLATFORM_UNSUPPORTED: "refusalEnableIncompatible",
  EXTENSION_RECOVERY_PENDING: "refusalRecoveryPending",
  EXTENSION_INSTALLED: "refusalStillInstalled",
  EXTENSION_REVOCATION_UNVERIFIED: "refusalEnableRevocationUnverified",
  EXTENSION_JOB_ACTIVE: "refusalJobActive",
  EXTENSION_NOT_RETAINED: "refusalNotRetained",
} as const;

export type LifecycleRefusalMessage =
  (typeof LIFECYCLE_REFUSAL_KEYS)[keyof typeof LIFECYCLE_REFUSAL_KEYS];

/** A critical advisory an enable must acknowledge, as the refusal names it. */
export interface RefusedAdvisory {
  key: string;
  reason: string;
  maxVersion: string | null;
}

/**
 * Why the platform refused a lifecycle change: an advisory to acknowledge,
 * erasures still owed, a known code in the reader's words, or, for anything
 * else, the platform's own text under the action's localised title.
 */
export type LifecycleRefusal =
  | { kind: "advisory"; advisory: RefusedAdvisory }
  | { kind: "pendingErasures"; count: number }
  | { kind: "known"; message: LifecycleRefusalMessage }
  | { kind: "other"; detail: string | null };

/** The refusal a failed lifecycle request carries, or null when the request was not refused. */
export function lifecycleRefusal(error: unknown): LifecycleRefusal | null {
  const cause = error instanceof ApiClientError ? error : (error as { cause?: unknown })?.cause;
  if (!(cause instanceof ApiClientError) || cause.status < 400 || cause.status >= 500) return null;
  if ([401, 403, 429].includes(cause.status)) return null;
  const payload = (cause.payload ?? {}) as {
    code?: unknown;
    error?: unknown;
    advisory?: { key?: unknown; reason?: unknown; maxVersion?: unknown };
    pendingErasures?: unknown;
  };
  const advisory = payload.advisory;
  if (
    advisory &&
    typeof advisory.key === "string" &&
    ADVISORY_KEY_PATTERN.test(advisory.key) &&
    typeof advisory.reason === "string"
  )
    return {
      kind: "advisory",
      advisory: {
        key: advisory.key,
        reason: advisory.reason,
        maxVersion: typeof advisory.maxVersion === "string" ? advisory.maxVersion : null,
      },
    };
  if (typeof payload.pendingErasures === "number" && payload.pendingErasures > 0)
    return { kind: "pendingErasures", count: payload.pendingErasures };
  if (typeof payload.code === "string" && Object.hasOwn(LIFECYCLE_REFUSAL_KEYS, payload.code))
    return {
      kind: "known",
      message: LIFECYCLE_REFUSAL_KEYS[payload.code as keyof typeof LIFECYCLE_REFUSAL_KEYS],
    };
  return { kind: "other", detail: typeof payload.error === "string" ? payload.error : null };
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
