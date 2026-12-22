import { z } from "zod/v4";
import type { PrivacySource } from "../privacy/contracts";
import { serverApiUrl } from "./server-url";

const runtimeSchema = z.object({
  controlledEngines: z.array(z.string()).optional(),
  separateLocalAi: z.boolean().optional(),
  remoteQueryIntegrations: z.array(z.string()).optional(),
  recipients: z.array(z.object({ id: z.string(), sources: z.array(z.string()) })),
  disabledNotices: z.array(
    z.object({
      id: z.string(),
      strings: z.record(z.string(), z.object({ privacyNotice: z.json() })),
    }),
  ),
  policyReady: z.boolean(),
  openFreeMap: z.boolean(),
  mapTiler: z.boolean(),
});

/** Operator legal facts published on /privacy, resolved server-side (env > DB > default). */
export interface PublicLegalConfig {
  /** Missing on older APIs. Never treat missing provider facts as an empty list. */
  runtime?: z.infer<typeof runtimeSchema>;
  dpoContact?: string;
  privacyDetails?: { en: string; de: string };
  name: string;
  street: string;
  postalCode: string;
  city: string;
  country: string;
  email: string;
  phone: string;
  /** Company that hosts this instance. Empty string → omit the hosting sentence. */
  hostingProvider: string;
  /** Data-center locations appended to the hosting sentence. Empty string → omit. */
  hostingLocations: string;
  /** Competent data-protection supervisory authority. Empty string → omit. */
  supervisoryAuthority: string;
  /** Link to the supervisory authority. Empty string → show just the name. */
  supervisoryAuthorityUrl: string;
  /** Days API warnings and errors are retained. Always a positive integer (defaults to 30). */
  serverLogRetentionDays: number;
  dataRequestEmail: string;
  dsarCaseRetentionDays: number;
  deploymentJurisdiction: string;
  privacySources: Array<Omit<PrivacySource, "contactCode" | "instructionsCode">>;
  /** Maximum backup age in days. Defaults to 30. */
  backupRetentionDays: number;
  /** Days administrator audit-log entries are kept (defaults to 365). */
  auditLogRetentionDays: number;
  /**
   * The enabled off-host backup target, named as the operator configured it,
   * and whether its copies are encrypted (null when the instance could not
   * tell); null while no target is enabled.
   */
  backupTarget: { label: string; encrypted: boolean | null } | null;
}

/** A label longer than any provider name the target accepts is not stated. */
const BACKUP_TARGET_LABEL_MAX_LENGTH = 200;

function backupTargetOf(raw: unknown): PublicLegalConfig["backupTarget"] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { label, encrypted } = raw as Record<string, unknown>;
  if (typeof label !== "string") return null;
  const text = label.trim();
  if (!text || text.length > BACKUP_TARGET_LABEL_MAX_LENGTH) return null;
  return { label: text, encrypted: typeof encrypted === "boolean" ? encrypted : null };
}

const asString = (v: unknown): string => (typeof v === "string" ? v : "");
const boundedNumber = (raw: unknown, fallback: number, min: number, max: number): number => {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
};

/**
 * Fetch the operator's published legal facts (hosting, supervisory authority,
 * log retention) from the API, which resolves them env > admin-database >
 * default. Used by the public legal pages. Returns null when the API is
 * unreachable or answers with an error; the pages then show an error state
 * instead of facts the operator did not configure.
 */
export async function fetchLegalConfig(): Promise<PublicLegalConfig | null> {
  try {
    const res = await fetch(`${serverApiUrl()}/api/legal-config`, {
      cache: "no-store",
    } as RequestInit);
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<PublicLegalConfig>;
    return {
      runtime: runtimeSchema.safeParse(data.runtime).data,
      dpoContact: asString(data.dpoContact),
      privacyDetails: {
        en: asString(data.privacyDetails?.en),
        de: asString(data.privacyDetails?.de),
      },
      name: asString(data.name),
      street: asString(data.street),
      postalCode: asString(data.postalCode),
      city: asString(data.city),
      country: asString(data.country),
      email: asString(data.email),
      phone: asString(data.phone),
      hostingProvider: asString(data.hostingProvider),
      hostingLocations: asString(data.hostingLocations),
      supervisoryAuthority: asString(data.supervisoryAuthority),
      supervisoryAuthorityUrl: asString(data.supervisoryAuthorityUrl),
      serverLogRetentionDays: boundedNumber(data.serverLogRetentionDays, 30, 1, 3650),
      dataRequestEmail: asString(data.dataRequestEmail),
      dsarCaseRetentionDays: boundedNumber(data.dsarCaseRetentionDays, 1095, 30, 3650),
      deploymentJurisdiction: asString(data.deploymentJurisdiction),
      privacySources: Array.isArray(data.privacySources) ? data.privacySources : [],
      backupRetentionDays: boundedNumber(data.backupRetentionDays, 30, 1, 36_500),
      auditLogRetentionDays: boundedNumber(data.auditLogRetentionDays, 365, 1, 36_500),
      backupTarget: backupTargetOf(data.backupTarget),
    };
  } catch {
    return null;
  }
}
