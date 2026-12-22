import type { PrivacySource } from "@openmapx/core/privacy";
import type { FastifyPluginAsync } from "fastify";
import { backupExportEncryption } from "../services/backup-export";
import { cachedBackupExportInventory } from "../services/backup-status";
import { lastTargetListing } from "../services/backup-targets/listing";
import { activeBackupTarget } from "../services/backup-targets/registry";
import { privacyRecipients } from "../services/privacy-recipients";
import { providerPolicyReady, revalidateProviderAccess } from "../services/provider-access";
import { retentionPeriods } from "../services/retention-settings";
import { resolveSettingValues } from "../services/settings";
import { loadMapSettings } from "../utils/map-settings";
import { declareRouteAuth } from "../utils/route-auth";
import { valhallaEndpoint } from "../utils/valhalla-endpoint";

/**
 * Public, unauthenticated read of the legal facts the published legal pages
 * need to render. Values resolve exactly like every other setting
 * (environment, then the administration's stored value, then the default),
 * and the periods are the ones the API's retention enforces. Only non-secret
 * legal fields are exposed here — never any setting from another group.
 */
const PUBLIC_LEGAL_SETTINGS = {
  name: "legal.controller.name",
  street: "legal.controller.street",
  postalCode: "legal.controller.postalCode",
  city: "legal.controller.city",
  country: "legal.controller.country",
  email: "legal.controller.email",
  phone: "legal.controller.phone",
  hostingProvider: "legal.hosting.provider",
  hostingLocations: "legal.hosting.locations",
  supervisoryAuthority: "legal.supervisoryAuthority.name",
  supervisoryAuthorityUrl: "legal.supervisoryAuthority.url",
  dataRequestEmail: "legal.dataRequestEmail",
  deploymentJurisdiction: "legal.deploymentJurisdiction",
  privacySources: "legal.privacySources",
} as const;
type PublicLegalFact = keyof typeof PUBLIC_LEGAL_SETTINGS;

/** The off-host target's name as the privacy page states it; its id when the provider cannot say. */
function targetLabel(target: NonNullable<ReturnType<typeof activeBackupTarget>>): string {
  try {
    return target.provider.label();
  } catch {
    return target.id;
  }
}

/** Only disclose encryption with current host and target evidence for the same instance. */
function copiesEncrypted(): boolean | null {
  const inventory = cachedBackupExportInventory();
  if (!inventory?.instanceId || backupExportEncryption(inventory.recipients) !== "on") return null;
  const listing = lastTargetListing(inventory.instanceId);
  if (
    !listing?.sidecars.length ||
    listing.unreadable.length ||
    listing.hasUnverifiedPayload ||
    listing.sidecars.some((sidecar) => !sidecar.payload.encrypted)
  )
    return null;
  return true;
}

export const legalConfigRoute: FastifyPluginAsync = async (fastify) => {
  declareRouteAuth(fastify, "public");

  fastify.get("/legal-config", async (_req, reply) => {
    const facts = Object.keys(PUBLIC_LEGAL_SETTINGS) as PublicLegalFact[];
    const values = await resolveSettingValues(facts.map((fact) => PUBLIC_LEGAL_SETTINGS[fact]));
    const text = (fact: PublicLegalFact) => values[PUBLIC_LEGAL_SETTINGS[fact]] as string;
    const periods = await retentionPeriods();
    const target = activeBackupTarget();
    const encrypted = target ? copiesEncrypted() : null;
    const privacySources = (values[PUBLIC_LEGAL_SETTINGS.privacySources] as PrivacySource[]).map(
      ({ contactCode: _contactCode, instructionsCode: _instructionsCode, ...publicSource }) =>
        publicSource,
    );

    const [{ getAllIntegrations }, map] = await Promise.all([
      import("../integration-host"),
      loadMapSettings(),
      revalidateProviderAccess(),
    ]);
    reply.header("Cache-Control", "no-store");
    return reply.send({
      runtime: {
        ...privacyRecipients(getAllIntegrations(), {
          externalElevation: valhallaEndpoint("/height")?.managed === false,
        }),
        policyReady: providerPolicyReady(),
        openFreeMap: map.onlineVectors,
        mapTiler: map.imagery.available && map.imagery.endpoint === "maptiler",
      },
      dpoContact: process.env.LEGAL_DPO_CONTACT?.trim() ?? "",
      privacyDetails: {
        en: process.env.LEGAL_PRIVACY_DETAILS_EN?.trim() ?? "",
        de: process.env.LEGAL_PRIVACY_DETAILS_DE?.trim() ?? "",
      },
      name: text("name"),
      street: text("street"),
      postalCode: text("postalCode"),
      city: text("city"),
      country: text("country"),
      email: text("email"),
      phone: text("phone"),
      hostingProvider: text("hostingProvider"),
      hostingLocations: text("hostingLocations"),
      supervisoryAuthority: text("supervisoryAuthority"),
      supervisoryAuthorityUrl: text("supervisoryAuthorityUrl"),
      serverLogRetentionDays: periods.serverLog,
      dataRequestEmail: text("dataRequestEmail") || text("email"),
      dsarCaseRetentionDays: periods.privacyCase,
      deploymentJurisdiction: text("deploymentJurisdiction"),
      privacySources,
      backupRetentionDays: periods.backup,
      auditLogRetentionDays: periods.auditLog,
      backupTarget: target
        ? {
            label: targetLabel(target),
            encrypted,
          }
        : null,
    });
  });
};
