/** The structured checks `openmapx check --json` prints; browser-safe, so the admin panel reads them too. */
import z from "zod/v4";
import { serviceIdSchema } from "./configuration-identifiers";

/**
 * A check id: a dotted name, optionally followed by `:` and the subject it
 * names (`service.health:valhalla`, `storage:docker`). Every later release
 * must read the ids an earlier one wrote.
 */
export const DIAGNOSTIC_CHECK_ID_PATTERN = /^[a-z][a-z0-9.-]*(:[a-z0-9][a-z0-9._-]*)?$/;
export const DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH = 500;
export const DIAGNOSTIC_CHECKS_MAX = 1024;
export const diagnosticCheckSchema = z.strictObject({
  id: z.string().max(128).regex(DIAGNOSTIC_CHECK_ID_PATTERN),
  service: serviceIdSchema.optional(),
  status: z.enum(["pass", "warn", "fail"]),
  message: z.string().max(DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH),
});
/** What `openmapx check --json` prints: one line holding this document. */
export const diagnosticCheckDocumentSchema = z.strictObject({
  checks: z.array(diagnosticCheckSchema).max(DIAGNOSTIC_CHECKS_MAX),
});
export type DiagnosticCheck = z.infer<typeof diagnosticCheckSchema>;
/**
 * Reads checks stored by any release: a key a later release adds is dropped,
 * so after a rollback the run still shows instead of reading as unavailable.
 */
export const storedDiagnosticChecksSchema = z.object({
  checks: z.array(z.object(diagnosticCheckSchema.shape)).max(DIAGNOSTIC_CHECKS_MAX),
});
