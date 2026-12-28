import { createHash } from "node:crypto";
import { notAllowedInAdmin } from "@openmapx/core/build-artifacts";
import {
  dataFingerprintSchema,
  dataManagerOperations,
  normalizeDataExecutionInput,
  ordinaryDataExecutionInputSchema,
  selectDataUpdateSteps,
} from "@openmapx/core/data-manager-contracts";
import * as dm from "@openmapx/core/data-manager-sdk";
import { canonicalJson } from "@openmapx/core/ops";
import { z } from "zod/v4";
import type { DataOperation } from "./admin-operation-catalog";
import { dataManagerOptions } from "./data-manager-options";

const factsSchema = dataManagerOperations.getDataUpdateFacts.responses[200].schema;
const evidenceSchema = z.strictObject({
  applied: factsSchema.shape.applied.unwrap(),
  policyFingerprint: dataFingerprintSchema,
});
export class UpdateConflict extends Error {}
const missing =
  "Apply a compatible configuration on the host and check Data Manager before refreshing.";
export const staleUpdate = "The refresh plan changed. Review a new preview before continuing.";

/** Recovery reconstructs only the accepted work. Every new admission also
 * requires matching live authority, even after an authenticated lookup miss. */
export function restoreUpdatePlan(operation: DataOperation, saved: unknown) {
  const evidence = evidenceSchema.parse(saved);
  const { revisionId, facts } = evidence.applied;
  const request = {
    region: operation.region,
    countries: operation.countries && [...new Set(operation.countries)].sort(),
    failFast: operation.failFast ?? false,
  };
  let selection: ReturnType<typeof selectDataUpdateSteps>;
  try {
    selection = selectDataUpdateSteps(facts, request);
  } catch {
    throw new UpdateConflict(
      "Check the region and transit countries required by the selected services.",
    );
  }
  const { steps, region, countries, builds } = selection;
  // Admin can only link refreshed sources. Never publish through a pending host build.
  const links = steps.filter(
    (step): step is "osm" | "fonts" =>
      builds.length === 0 &&
      ((step === "osm" && !!facts.streetConsumer && region === facts.region) ||
        (step === "fonts" && !!facts.glyphConsumer)),
  );
  const requests: unknown[] = steps.map((step) => {
    switch (step) {
      case "osm":
        return { kind: "download-osm", region };
      case "transit":
        return { kind: "transit-sync", countries };
      case "fonts":
        return { kind: "download-fonts" };
      default:
        throw new UpdateConflict(missing);
    }
  });
  if (links.length) requests.push({ kind: "link-current", revisionId, sources: links });
  const inputs = requests.map((input) =>
    ordinaryDataExecutionInputSchema.parse(normalizeDataExecutionInput(input)),
  );
  const plan = { version: 1 as const, revisionId, ...selection, links, enabled: facts.enabled };
  const content = canonicalJson({ plan, request, inputs, evidence });
  const digest = createHash("sha256").update(content).digest("hex");
  const update = { ...plan, digest };
  const checkpoint = { evidence, plan: update };
  if (Buffer.byteLength(canonicalJson(checkpoint)) > 48 * 1024)
    throw new UpdateConflict("The refresh plan exceeds the checkpoint size limit.");
  return { update, inputs, checkpoint };
}

export function previewUpdatePlan(operation: DataOperation, response: unknown) {
  const parsed = factsSchema.safeParse(response);
  if (!parsed.success || !parsed.data.applied) throw new UpdateConflict(missing);
  const { applied, allowedRegions, allowedCountries, existingExtracts } = parsed.data;
  // A download can add the requested extract during this job. Recheck
  // compatibility each time without binding transient inventory to the digest.
  const policyFingerprint = createHash("sha256")
    .update(
      canonicalJson({
        allowedRegions: [...allowedRegions].sort(),
        allowedCountries: [...allowedCountries].sort(),
      }),
    )
    .digest("hex");
  const plan = restoreUpdatePlan(operation, { applied, policyFingerprint });
  const { region, countries } = plan.update;
  if (region && !allowedRegions.includes(region))
    throw new UpdateConflict(notAllowedInAdmin("OPENMAPX_ALLOWED_REGIONS", [region]));
  // Data Manager reports only the countries that both settings allow.
  const outside = countries.filter((country) => !allowedCountries.includes(country));
  if (outside.length)
    throw new UpdateConflict(
      notAllowedInAdmin(
        "OPENMAPX_ALLOWED_COUNTRIES or the timetable selection (TRANSITOUS_COUNTRIES or MOTIS_FEED_ALLOW_LIST)",
        outside,
      ),
    );
  if (
    region &&
    (applied.facts.enabled.includes("regol-server") ||
      (plan.update.links.includes("osm") && applied.facts.enabled.includes("nominatim"))) &&
    existingExtracts.some((name) => name !== `${region.replaceAll("/", "-")}.osm.pbf`)
  )
    throw new UpdateConflict(
      "Regional search requires one matching street extract. Check the existing extracts on the host.",
    );

  return { ...plan, osmIdentity: parsed.data.osmIdentity };
}

export async function resolveUpdatePlan(operation: DataOperation, signal?: AbortSignal) {
  try {
    return previewUpdatePlan(
      operation,
      dm.unwrapDataManagerResponse(await dm.getDataUpdateFacts(dataManagerOptions(signal))),
    );
  } catch (error) {
    if (error instanceof UpdateConflict) throw error;
    throw new UpdateConflict(missing);
  }
}

export function updateLines({ update }: ReturnType<typeof restoreUpdatePlan>, failFast?: boolean) {
  if (!update.steps.length)
    return ["No local source data is required by the applied configuration or this request."];
  return [
    ...update.steps.map((step) => {
      switch (step) {
        case "osm":
          return `Download OSM for ${update.region}`;
        case "transit":
          return `Refresh transit for ${update.countries.join(", ")}. Confirming permits a MOTIS restart and interruption during promotion.`;
        case "fonts":
          return "Download map glyphs";
        default:
          throw new UpdateConflict(missing);
      }
    }),
    ...(update.links.length
      ? [`Sync links for ${update.links.join(", ")} after successful downloads`]
      : []),
    ...(update.steps.length > 1
      ? [
          failFast
            ? "Stop at the first failing step"
            : "Continue independent downloads after a failure",
        ]
      : []),
  ];
}
