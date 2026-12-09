/** Closed non-secret ownership projection carried by a configuration generation. */
import z from "zod/v4";
import {
  AGE_RECIPIENT_PATTERN,
  MAX_BACKUP_RECIPIENTS,
  parseRecipientList,
} from "./backup-recipients";
import { normalizeReleaseSelection } from "./release-selection";

export type PlatformField<T> = { source: "host" } | { source: "database"; value: T };
const field = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion("source", [
    z.strictObject({ source: z.literal("host") }),
    z.strictObject({ source: z.literal("database"), value }),
  ]);
const domain = z
  .string()
  .max(253)
  .refine(
    (value) =>
      value === "localhost" ||
      value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)),
    "Expected a hostname without scheme, port or path",
  );
const email = z.email().max(320);
const releaseSelector = z
  .string()
  .max(128)
  .refine((value) => {
    try {
      normalizeReleaseSelection(value);
      return true;
    } catch {
      return false;
    }
  }, "Invalid release selector");
const region = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/);
const retention = z.number().int().min(1).max(36500);
const recipients = z.array(z.string().regex(AGE_RECIPIENT_PATTERN)).max(MAX_BACKUP_RECIPIENTS);
export const platformConfigurationSchema = z.strictObject({
  version: z.literal(1),
  domain: field(domain).optional(),
  acmeEmail: field(email).optional(),
  releaseSelector: field(releaseSelector).optional(),
  defaultRegion: field(region).optional(),
  backupRetentionDays: field(retention).optional(),
  backupRecipients: field(recipients).optional(),
});
export type PlatformConfiguration = z.infer<typeof platformConfigurationSchema>;
export type PlatformValues = {
  domain: string;
  acmeEmail: string;
  releaseSelector: string;
  defaultRegion: string | null;
  backupRetentionDays: number;
  /** Empty: backups leave the host unencrypted. */
  backupRecipients: string[];
};
export function resolvePlatformConfiguration({
  saved,
  env = {},
  overrides = {},
}: {
  saved?: PlatformConfiguration;
  env?: Readonly<Record<string, string | undefined>>;
  overrides?: Partial<PlatformValues>;
}) {
  const ownership = saved ? platformConfigurationSchema.parse(saved) : undefined;
  // Each host value is read only when it is the effective one, so a host slot
  // an adopted field supersedes is never parsed.
  const host: { [K in keyof PlatformValues]: () => PlatformValues[K] } = {
    domain: () => env.DOMAIN || "localhost",
    acmeEmail: () => env.ACME_EMAIL || "admin@example.com",
    releaseSelector: () => env.OPENMAPX_RELEASE || "stable",
    defaultRegion: () => env.OPENMAPX_REGION || null,
    backupRetentionDays: () => Number(env.RETENTION_BACKUP_DAYS || 30),
    backupRecipients: () => parseRecipientList(env.BACKUP_RECIPIENTS ?? ""),
  };
  const values = {} as PlatformValues;
  const sources = {} as Record<keyof PlatformValues, "host" | "database" | "invocation">;
  for (const key of Object.keys(host) as (keyof PlatformValues)[]) {
    const adopted = ownership?.[key];
    const value =
      overrides[key] !== undefined
        ? overrides[key]
        : adopted?.source === "database"
          ? adopted.value
          : host[key]();
    sources[key] =
      overrides[key] !== undefined
        ? "invocation"
        : adopted?.source === "database"
          ? "database"
          : "host";
    // Validate only the effective value; an explicitly adopted field supersedes its host slot.
    const schema = {
      domain,
      acmeEmail: email,
      releaseSelector,
      defaultRegion: region.nullable(),
      backupRetentionDays: retention,
      backupRecipients: recipients,
    }[key];
    Object.assign(values, { [key]: schema.parse(value) });
  }
  return { values, sources, warnings: [] as string[] };
}
