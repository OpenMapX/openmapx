import type { db as defaultDb } from "../db/index.js";
import { processLogger } from "../process-logger.js";
import { raiseAttention, resolveAttention } from "../services/attention.js";
import { settingDefinition } from "../services/settings.js";
import { errorNameCode } from "./error-name-code.js";
import { PrivacyRequestError } from "./errors.js";
import {
  PrivacyLegalConfigurationError,
  resolvePrivacyReportLegalFacts,
} from "./report-settings.js";

const ATTENTION_KEY = "privacy-setup-incomplete";

/**
 * The operator's details for the report of an export. While they are missing
 * or invalid the export is refused, and the administrators read what to
 * correct: only they can help, and the deadline of the request is running.
 */
export async function exportLegalFacts(database: typeof defaultDb) {
  let facts: Awaited<ReturnType<typeof resolvePrivacyReportLegalFacts>>;
  try {
    facts = await resolvePrivacyReportLegalFacts(database);
  } catch (error) {
    // Only missing or invalid legal facts are a configuration problem; a
    // database failure must surface as itself.
    if (!(error instanceof PrivacyLegalConfigurationError)) throw error;
    await raiseSetupIncomplete(error, database).catch((raiseError: unknown) =>
      processLogger.warn(
        { code: errorNameCode(raiseError, "ATTENTION_FAILED") },
        "Could not raise the attention item for the incomplete privacy setup",
      ),
    );
    throw new PrivacyRequestError("PRIVACY_CONFIGURATION_INCOMPLETE", 503);
  }
  await resolveAttention(ATTENTION_KEY, database);
  return facts;
}

async function raiseSetupIncomplete(
  { message, setting }: PrivacyLegalConfigurationError,
  database: typeof defaultDb,
): Promise<void> {
  const problem = setting ? `“${settingDefinition(setting).label}” is missing.` : `${message}.`;
  await raiseAttention(
    {
      key: ATTENTION_KEY,
      severity: "warning",
      source: "privacy",
      // The next export after the correction resolves it; an administrator
      // may dismiss it before.
      clearance: "acknowledge",
      // Acknowledged but not corrected, it returns with the first refused
      // export of another day.
      occurrenceRef: `${new Date().toISOString().slice(0, 10)}:${setting ?? "invalid"}`,
      code: "privacy-setup-incomplete",
      title: "Personal data cannot be downloaded because the privacy setup is incomplete",
      detail: `${problem} An export for a privacy request was refused. Complete the privacy setup, then repeat the export or tell the person that their download works now. Until then the case stays open and its deadline keeps running.`,
      action: {
        label: "Open privacy setup",
        href: `/admin/privacy-setup${setting ? `?field=${setting}` : ""}`,
      },
    },
    database,
  );
}
