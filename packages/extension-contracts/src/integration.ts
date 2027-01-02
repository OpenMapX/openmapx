import z from "zod/v4";
import { BACKEND_ENTRY_PATH, integrationArchiveEntryKind, WEB_ENTRY_PATH } from "./archive";
import { checkCapabilityName } from "./capabilities";
import { EXTENSION_CONFIG_KEY_PATTERN } from "./extension";
import { componentIdSchema, feedIdSchema, reservedIdError } from "./identifiers";
import { parseLicensing } from "./licensing";
import { licensingSchema } from "./licensing-schema";
import { parseMediaHostEntry } from "./media-hosts";
import { platformVersionSchema } from "./platform";
import { semverSchema } from "./semver";
import type { ManifestProvenance } from "./service-types";
import { checkSubjectData, subjectDataFields } from "./subject-data";

const governanceUrlSchema = z.url().refine((value) => {
  const protocol = new URL(value).protocol;
  return protocol === "https:" || protocol === "http:";
}, "must be an HTTP(S) URL");

const mediaHostSchema = z
  .string()
  .refine((entry) => {
    const slash = entry.indexOf("/");
    return slash < 0 || entry.endsWith("/");
  }, "invalid mediaHosts entry: a path prefix must end in / (cdn.example.com/images/), so it never admits a sibling path like /images-other/")
  .refine(
    (entry) => parseMediaHostEntry(entry) !== null,
    "invalid mediaHosts entry: use a public host (cdn.example.com), a subdomain wildcard (*.example.com) or a host with a path prefix (cdn.example.com/images/), without scheme, port, query, IP address, localhost or dot segments; no wildcard over a shared hosting domain (*.amazonaws.com) or a public suffix (*.co.uk)",
  );

export const dataSourceSchema = z.object({
  // Source matching: connects this entry to provider source values
  sourceId: feedIdSchema,

  /**
   * The integration domain whose data this source supplies, for an
   * integration in several domains whose sources serve different ones.
   * Decides where the source is credited by domain and its legal-page
   * section. Defaults to the integration's first domain.
   */
  domain: z.string().min(1).optional(),

  // Identity
  name: z.string(),
  url: z.string(),
  /** Organization ultimately responsible for the source data. */
  owner: z.string().min(1).optional(),
  termsUrl: governanceUrlSchema.optional(),
  methodologyUrl: governanceUrlSchema.optional(),
  dataUseClass: z
    .enum(["open", "attribution", "share-alike", "non-commercial", "restricted", "unknown"])
    .optional(),
  credentialOwner: z.enum(["none", "instance-operator", "openmapx-project", "end-user"]).optional(),
  /** Date on which the source contract and terms were last reviewed. */
  reviewedAt: z.iso.date().optional(),
  /**
   * Actual data-API host(s) this source's requests go to, when they differ from
   * the registrable domain of `url` (which is usually the human-facing dataset /
   * open-data portal page). Lets the `check-data-flows` guard recognise a
   * legitimate, same-controller data host: e.g. a source whose `url` is
   * `https://data.public.lu/...` but whose feed is fetched from `www.cita.lu`.
   * Hosts (or registrable domains) only; no scheme/path.
   */
  apiHosts: z.array(z.string()).optional(),
  /**
   * Image hosts the image proxy may fetch for this source. Each entry is an
   * exact host (`weathercam.digitraffic.fi`), a subdomain wildcard
   * (`*.thb.gov.tw`), or a host with a path prefix
   * (`s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/`). No scheme, port,
   * query, bare `*`, wildcard over one label, a public suffix or a shared
   * hosting domain, IP literal, `localhost`, path prefix without its closing
   * `/`, or `.`/`..`/empty path segment (`parseMediaHostEntry`).
   */
  mediaHosts: z.array(mediaHostSchema).optional(),

  // License & Attribution
  licensing: z.unknown().transform((value, ctx) => {
    const licensing = parseLicensing(value);
    if (!licensing || licensing.bindings.length === 0) {
      ctx.addIssue({ code: "custom", message: "Invalid structured licensing" });
      return z.NEVER;
    }
    return licensing;
  }),
  attribution: z.string().optional(),
  /**
   * The source's logo, shipped in the integration's own archive. The
   * attribution policy's `logo` stays the closed list of reviewed built-in
   * assets; this path belongs to the source that ships the file.
   */
  logoAsset: z
    .string()
    .max(256)
    .regex(/\.(?:svg|png|webp)$/)
    .refine((path) => integrationArchiveEntryKind(path) === "asset", "must be a file under assets/")
    .optional(),
  /** Operator/privacy context, not credit copy. Required notices belong in attribution/licensing. */
  notes: z.string().optional(),
  commercialUse: z.enum(["yes", "no", "conditional", "unknown"]).optional(),
  /** Explicit dataset redistribution assertions; omitted means unknown. */
  redistribution: z
    .object({
      sourceData: z.enum(["yes", "no", "conditional", "unknown"]),
      derivedData: z.enum(["yes", "no", "conditional", "unknown"]),
    })
    .optional(),
  /** Human-readable obligations attached to a conditional permission. */
  usageConditions: z.array(z.string().min(1).max(1_000)).max(32).optional(),

  // Privacy
  providerCountry: z.string(),
  providerPrivacyUrl: z.string(),
  endUserExposure: z.enum(["direct", "mixed", "proxied", "server-only", "build-time"]).optional(),
  personalData: z.boolean().optional(),
  cookies: z.boolean().optional(),
  dpaAvailable: z.boolean().optional(),
  dpaUrl: z.string().optional(),
  /**
   * What the requests to this provider carry while the integration runs.
   * `query` (the default) can include what a visitor asks for, such as a
   * position, a search text or the place they opened. `fixed` requests are the
   * same for everyone, such as a whole feed or a station list. `none` means no
   * request goes to this provider: the data comes from a service, file or
   * database of the instance, or the entry credits a supplier of another
   * source. The privacy page names the recipients of visitor queries, and
   * **Local queries only** stops everything but `none`.
   */
  requests: z.enum(["query", "fixed", "none"]).optional(),
  /**
   * Settings in `configSchema` without which this source is not asked, such as
   * its API key or the option that turns it on. A setting counts as missing
   * while it is empty, `false` or `"off"`. The host skips an integration none
   * of whose sources can answer.
   */
  requiredConfigKeys: z.array(z.string().min(1)).min(1).optional(),
});

/** Serialized source metadata after authoring validation and normalization. */
export const dataSourceOutputSchema = dataSourceSchema.extend({ licensing: licensingSchema });

/**
 * Operator-facing "how to obtain this credential" guidance attached to a
 * `configSchema` property under the `x-openmapx-setup` key. The admin panel
 * renders it next to the credential/API-key input so an operator can sign up,
 * follow the steps, and paste the value without leaving the page.
 *
 * Attach it to any credential-bearing property: a vault secret
 * (`x-openmapx-secret: true`) or a plain key field (`format: "password"`):
 *
 * ```json
 * "apiKey": {
 *   "type": "string",
 *   "title": "Provider API key",
 *   "x-openmapx-secret": true,
 *   "x-openmapx-setup": {
 *     "url": "https://provider.example/account/keys",
 *     "steps": ["Create a free account.", "Open Account → API keys.", "Copy the key."],
 *     "cost": "Free tier: 100k requests/month",
 *     "notes": "Activation can take a few minutes.",
 *     "email": {
 *       "to": "api@provider.example",
 *       "subject": "API access request",
 *       "body": "Hello,\n\nI'd like to request an API key for ..."
 *     }
 *   }
 * }
 * ```
 */
export const credentialSetupSchema = z.object({
  /** Where to sign up / request access / open the API-key dashboard. */
  url: z.string().optional(),
  /** Label for the primary action button (defaults to "Get API key"). */
  urlLabel: z.string().optional(),
  /** Ordered, human-readable steps to obtain the credential. */
  steps: z.array(z.string()).optional(),
  /** Free-tier / pricing summary, e.g. "Free up to 100k requests/month". */
  cost: z.string().optional(),
  /** Caveats worth flagging up front (approval delay, regional limits…). */
  notes: z.string().optional(),
  /**
   * Pre-written request email for providers that grant access manually.
   * Rendered as a `mailto:` link with the subject/body pre-filled.
   */
  email: z
    .object({
      to: z.string(),
      subject: z.string().optional(),
      body: z.string().optional(),
    })
    .optional(),
});

export type CredentialSetup = z.infer<typeof credentialSetupSchema>;

/**
 * Read the `x-openmapx-setup` guidance off a single `configSchema` property
 * definition, validating its shape. Returns `undefined` when absent or
 * malformed so callers can render defensively. Keeps the magic key name in one
 * place for both the API (credential-status builder) and the admin UI.
 */
export function readCredentialSetup(propertyDef: unknown): CredentialSetup | undefined {
  if (!propertyDef || typeof propertyDef !== "object") return undefined;
  const raw = (propertyDef as Record<string, unknown>)["x-openmapx-setup"];
  if (!raw) return undefined;
  const parsed = credentialSetupSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Platform backends whose instance the deployment chooses. Integrations ask
 * for the instance in use with `ctx.resolvePlatformEndpoint(id)`, and a health
 * check probes it as `${endpoint:<id>}`; both resolve the self-hosted service
 * when it is enabled, then the integration's own URL setting
 * (`endpointConfigKeys`), then the operator's URL, then the public default.
 * `motis` is a self-hosted MOTIS; `transitous` the hosted MOTIS of Transitous.
 */
export const PLATFORM_ENDPOINT_IDS = [
  "overpass",
  "nominatim",
  "photon",
  "pelias",
  "osrm",
  "valhalla",
  "motis",
  "transitous",
] as const;
export type PlatformEndpointId = (typeof PLATFORM_ENDPOINT_IDS)[number];

export function isPlatformEndpointId(value: string): value is PlatformEndpointId {
  return (PLATFORM_ENDPOINT_IDS as readonly string[]).includes(value);
}

/**
 * A URL template using `${endpoint:<id>}` starts with it, followed by a path or
 * nothing, and uses it once, so the probe stays on the endpoint's origin.
 */
export const ENDPOINT_URL_TEMPLATE = /^\$\{endpoint:[\w-]+\}(?:\/(?![\s\S]*\$\{endpoint:)|$)/;

/** `${endpoint:<id>}` placeholders in `text` naming no known platform endpoint. */
function unknownEndpointPlaceholders(text: string): string[] {
  const opener = "${endpoint:";
  const unknown: string[] = [];
  let start = text.indexOf(opener);
  while (start !== -1) {
    const end = text.indexOf("}", start + opener.length);
    if (end === -1) break;
    const id = text.slice(start + opener.length, end);
    if (!isPlatformEndpointId(id)) unknown.push(id);
    start = text.indexOf(opener, end + 1);
  }
  return unknown;
}

const healthCheckSchema = z.object({
  name: z.string().optional(),
  type: z.enum(["http", "ping", "tcp", "custom"]),
  url: z.string().optional(),
  /**
   * Template with `${configKey}` placeholders resolved from the integration's
   * configSchema cascade (defaults → database → vault → env). Use this when
   * the probe needs an API key or similar; the placeholder name must match a
   * key declared in `configSchema.properties`. `${service:<id>}` is a
   * self-hosted service's URL, and `${endpoint:<id>}` the instance of a
   * platform backend in use (`PLATFORM_ENDPOINT_IDS`): only as the whole
   * URL prefix and never in headers.
   */
  urlTemplate: z.string().optional(),
  /** Same substitution rules as `urlTemplate`. */
  headers: z.record(z.string(), z.string()).optional(),
  /**
   * configSchema keys that must resolve to a non-empty value for the probe
   * to run. When any is missing, the health check reports "unconfigured"
   * instead of attempting the request.
   */
  requiredConfigKeys: z.array(z.string()).optional(),
  category: z.string().optional(),
});

export const layerSelectorPreviewPathSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((path) => !path.includes("\\"), "Preview path must use forward slashes")
  .refine((path) => !/^[a-z][a-z0-9+.-]*:/i.test(path), "Preview path must not be a URL")
  .refine((path) => !path.startsWith("/"), "Preview path must be relative")
  .refine(
    (path) =>
      path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
    "Preview path contains an invalid segment",
  )
  .refine((path) => path.toLowerCase().endsWith(".svg"), "Preview path must reference an SVG");

const layerSelectorSchema = z.object({
  group: z.enum(["map-details", "map-tools", "map-types"]),
  labelKey: z.string(),
  icon: z.string().optional(),
  preview: layerSelectorPreviewPathSchema.nullable().optional(),
  quickSelector: z.boolean().optional(),
  section: z.enum(["transport", "outdoors", "weatherEnvironment"]).optional(),
});

const overlayLegendItemSchema = z.object({
  color: z.string(),
  label: z.string().optional(),
  labelKey: z.string().optional(),
});

const overlayLegendSchema = z.object({
  kind: z.enum(["categorical", "ramp"]),
  title: z.string().optional(),
  titleKey: z.string().optional(),
  /** categorical: discrete swatches. */
  items: z.array(overlayLegendItemSchema).optional(),
  /** ramp: a value→color gradient. */
  stops: z.array(z.object({ value: z.number(), color: z.string() })).optional(),
});

/**
 * Lightweight, non-visual overlay config the host reads for any map overlay
 * (declarative legend, mutual-exclusion peers, zoom gating). Markers and popups
 * are rendered by the integration's own `map-layer.tsx` code, not the manifest.
 */
const overlaySchema = z.object({
  id: z
    .string()
    .max(48)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .optional(),
  excludes: z.array(z.string()).optional(),
  minZoom: z.number().optional(),
  legend: overlayLegendSchema.optional(),
});

const searchCategorySchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  showInChipBar: z.boolean().optional(),
  iconPath: z.string().optional(),
});

/** Declaring a panel, even an empty object, means the integration has one. */
const panelSchema = z.strictObject({ detents: z.enum(["list", "place"]).optional() });

const frontendSchema = z.object({
  entry: z.literal(WEB_ENTRY_PATH).optional(),
  mapLayer: z.boolean().optional(),
  /**
   * Groups integrations that render ONE shared map-layer component. Several
   * providers can back a single overlay (street-level imagery is served by
   * Panoramax, Mapillary and others through one coverage layer); MapLayerHost
   * mounts such a layer once, for the first integration in registry order.
   */
  sharedMapLayer: z.string().optional(),
  legend: z.boolean().optional(),
  legendKind: z.enum(["card", "toolbar"]).optional(),
  panel: panelSchema.optional(),
  mapControl: z.boolean().optional(),
  searchCategory: searchCategorySchema.optional(),
  layerSelector: layerSelectorSchema.optional(),
  overlay: overlaySchema.optional(),
});

/** Strict, so a manifest declaring a field the host does not run fails by name. */
const backendSchema = z.strictObject({
  routes: z.boolean().optional(),
  entry: z.literal(BACKEND_ENTRY_PATH).optional(),
});

const databaseSchema = z.strictObject({ migrations: z.literal(true) });

const infrastructureSchema = z.object({
  dataRequirements: z.array(z.string()).optional(),
  planetScale: z.boolean().optional(),
});

export const integrationSubjectDataSchema = z
  .object({
    storesPersonalData: subjectDataFields.storesPersonalData,
    strategy: subjectDataFields.strategy,
    registrationIds: subjectDataFields.registrationIds,
    /**
     * An installed integration's personal-data registrations as plain
     * objects. Their schema lives in the host, which validates each entry
     * when it builds the catalogue.
     */
    registrations: z.array(z.record(z.string(), z.unknown())).max(64).optional(),
    operatorInstructions: subjectDataFields.operatorInstructions,
  })
  .strict()
  .superRefine((value, ctx) => {
    checkSubjectData(value, ctx, "integration");
    if (!value.storesPersonalData && (value.registrations?.length ?? 0) > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["registrations"],
        message: "registrations need storesPersonalData",
      });
    }
  });
export type IntegrationSubjectData = z.infer<typeof integrationSubjectDataSchema>;

const requireEntrySchema = z
  .object({
    service: z.string().optional(),
    capability: z.string().optional(),
    optional: z.boolean().optional(),
  })
  .refine((v) => !!v.service !== !!v.capability, {
    message: "each requires entry must set exactly one of 'service' or 'capability'",
  });

/**
 * Integration config keys are lowerCamel. The host variable splits their
 * words: `rateLimitPerIpPerHour` is `INTEGRATION_<ID>_RATE_LIMIT_PER_IP_PER_HOUR`.
 */
// lowerCamel with each later word a capital followed by lower-case letters or
// digits (`apiKey`, not `APIKey` or `keyA`), so the environment variable that
// splits the words (`API_KEY`) names exactly one key. Extension-level keys use
// the same grammar.
const INTEGRATION_CONFIG_KEY_REGEX = EXTENSION_CONFIG_KEY_PATTERN;

const integrationConfigSchema = z.record(z.string(), z.unknown()).superRefine((schema, context) => {
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return;
  for (const key of Object.keys(properties)) {
    if (!INTEGRATION_CONFIG_KEY_REGEX.test(key))
      context.addIssue({
        code: "custom",
        path: ["properties", key],
        message: "integration config keys must be lowerCamel",
      });
  }
});

const integrationManifestShape = {
  // A filesystem directory name (`integrations/<id>/`, `custom_integrations/<id>/`)
  // and part of generated configuration, so it is limited to a bounded slug.
  id: componentIdSchema,
  name: z.string().optional(),
  version: z.string().optional(),
  description: z.string().optional(),
  author: z.string().optional(),
  license: z.string().optional(),
  documentation: z.string().optional(),
  platform: platformVersionSchema.optional(),
  /** Web extension protocol of the `dist/web` bundle; only an integration that ships one states it. */
  webPlatform: platformVersionSchema.optional(),

  domains: z.array(z.string()),

  dependencies: z.array(z.string()).optional(),
  requires: z.array(requireEntrySchema).optional(),

  frontend: frontendSchema.optional(),
  backend: backendSchema.optional(),
  database: databaseSchema.optional(),

  configSchema: integrationConfigSchema.optional(),
  /**
   * The setting in `configSchema` that overrides a platform endpoint for this
   * integration, ranked after the self-hosted service and before the
   * operator's URL: `{ "motis": "endpoint" }`.
   */
  endpointConfigKeys: z.record(z.string(), z.string()).optional(),

  healthCheck: z.union([healthCheckSchema, z.array(healthCheckSchema)]).optional(),
  /** Minimum time between background probes; explicit admin checks remain immediate. */
  healthCheckIntervalMs: z.number().int().min(60_000).optional(),
  /** Display label. Store trust comes from digest pins, never from this field. */
  quality: z.enum(["built-in", "community"]).optional(),

  /**
   * Static sources refuse keys the schema does not name, so a misspelled field
   * such as credit text under `attributionText` fails validation instead of
   * being dropped silently.
   */
  dataSources: z.array(z.strictObject(dataSourceSchema.shape)).optional(),
  /**
   * The integration supplies its data sources at runtime through
   * `ctx.setDataSources()` instead of a static `dataSources` list: for an
   * integration that fronts an upstream whose feed set changes without an
   * OpenMapX release. Legal-table purpose/data-sent strings are keyed
   * `domain:<domain>` under `strings/<locale>.json` `dataSources`.
   */
  runtimeDataSources: z.literal(true).optional(),

  infrastructure: infrastructureSchema.optional(),
  subjectData: integrationSubjectDataSchema.optional(),
};

/** A built-in integration manifest. Unknown top-level keys are refused. */
export const integrationManifestSchema = z.strictObject(integrationManifestShape);

/**
 * An installed community integration manifest: it states the extension
 * protocol it was written for and a semantic version, and may only call
 * itself `community`.
 */
export const communityIntegrationManifestSchema = z.strictObject({
  ...integrationManifestShape,
  version: semverSchema,
  platform: platformVersionSchema,
  quality: z.literal("community").optional(),
});

export type IntegrationManifest = z.infer<typeof integrationManifestSchema>;
export type IntegrationRequireEntry = z.infer<typeof requireEntrySchema>;
export type IntegrationDataSource = z.infer<typeof dataSourceSchema>;
export type IntegrationHealthCheck = z.infer<typeof healthCheckSchema>;
export type IntegrationFrontend = z.infer<typeof frontendSchema>;
export type IntegrationPanel = z.infer<typeof panelSchema>;
export type IntegrationLayerSelector = z.infer<typeof layerSelectorSchema>;
export type IntegrationOverlay = z.infer<typeof overlaySchema>;
export type IntegrationOverlayLegend = z.infer<typeof overlayLegendSchema>;
export type IntegrationSearchCategory = z.infer<typeof searchCategorySchema>;

export interface ManifestValidationResult {
  valid: boolean;
  errors: string[];
}

export type DataSourceValidationResult =
  | { valid: true; errors: []; dataSource: IntegrationDataSource }
  | { valid: false; errors: string[] };

/** Rules beyond the schema shape that every data source must meet. */
function dataSourceRuleErrors(ds: IntegrationDataSource, domains: readonly string[]): string[] {
  const errors: string[] = [];
  if (!ds.sourceId) errors.push("dataSources[].sourceId is required");
  if (!ds.name) errors.push("dataSources[].name is required");
  if (!ds.url) errors.push("dataSources[].url is required");
  if (!ds.providerCountry) errors.push("dataSources[].providerCountry is required");
  if (!ds.providerPrivacyUrl) errors.push("dataSources[].providerPrivacyUrl is required");
  if (ds.domain !== undefined && !domains.includes(ds.domain)) {
    errors.push(
      `dataSources[${ds.sourceId}].domain "${ds.domain}" is not one of the manifest domains`,
    );
  }
  return errors;
}

/**
 * Validate one data source against the rules a manifest's static
 * `dataSources` entries meet at load, for an integration with the given
 * `domains`. The host applies it to every source an integration supplies
 * through `ctx.setDataSources()`. A valid result carries the parsed source,
 * with unknown keys stripped.
 */
export function validateDataSource(
  raw: unknown,
  domains: readonly string[],
): DataSourceValidationResult {
  const parsed = dataSourceSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map(
        (issue) => `dataSources[].${issue.path.join(".")}: ${issue.message}`,
      ),
    };
  }
  const errors = dataSourceRuleErrors(parsed.data, domains);
  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, errors: [], dataSource: parsed.data };
}

/**
 * Validate an integration manifest. A built-in manifest (`firstParty`) may
 * leave `platform` and `version` out; a community manifest must state both
 * and may only require well-known or `<vendor>/<name>` capabilities.
 */
export function validateManifest(
  raw: unknown,
  provenance: ManifestProvenance,
): ManifestValidationResult {
  const result = (
    provenance.firstParty ? integrationManifestSchema : communityIntegrationManifestSchema
  ).safeParse(raw);
  if (result.success) {
    const manifest = result.data;
    const errors: string[] = [];
    if (!provenance.firstParty) {
      const reserved = reservedIdError(manifest.id);
      if (reserved) errors.push(reserved);
      for (const [index, entry] of (manifest.requires ?? []).entries()) {
        if (
          entry.capability !== undefined &&
          !checkCapabilityName(entry.capability, "capability").ok
        )
          errors.push(
            `requires[${index}].capability: "${entry.capability}" is neither a well-known capability nor namespaced as "<vendor>/<name>"`,
          );
      }
    }

    if (provenance.firstParty && manifest.subjectData?.registrations !== undefined) {
      errors.push(
        "manifest.subjectData.registrations: built-in integrations register in the catalogue",
      );
    }
    if (manifest.frontend?.legendKind !== undefined && manifest.frontend.legend !== true) {
      errors.push("manifest.frontend.legendKind: needs frontend.legend");
    }
    if (manifest.frontend?.entry !== undefined && manifest.webPlatform === undefined) {
      errors.push("manifest.webPlatform: required when frontend.entry is set");
    }

    if (!manifest.id) {
      errors.push("manifest.id is required");
    }
    if (!manifest.domains?.length) {
      errors.push("manifest.domains must contain at least one domain");
    }
    // dataSources is encouraged for integrations with backend routes but not enforced:
    // orchestrator integrations aggregate providers that declare their own data sources.
    // Only enforce healthCheck for required (non-optional) service dependencies.
    // Optional capability requirements (e.g. on orchestrator integrations) don't mandate a healthCheck.
    const hasRequiredServiceDep = manifest.requires?.some((r) => r.optional !== true && r.service);
    if (hasRequiredServiceDep && !manifest.healthCheck) {
      errors.push(
        "manifest.healthCheck is required for integrations with infrastructure dependencies (requires)",
      );
    }
    const configKeys = Object.keys(
      ((manifest.configSchema as { properties?: Record<string, unknown> } | undefined)
        ?.properties ?? {}) as Record<string, unknown>,
    );
    for (const source of manifest.dataSources ?? []) {
      for (const key of source.requiredConfigKeys ?? []) {
        if (!configKeys.includes(key)) {
          errors.push(
            `manifest.dataSources[${source.sourceId}].requiredConfigKeys: "${key}" is not a configSchema property`,
          );
        }
      }
    }
    for (const [endpointId, configKey] of Object.entries(manifest.endpointConfigKeys ?? {})) {
      if (!isPlatformEndpointId(endpointId)) {
        errors.push(
          `manifest.endpointConfigKeys: unknown endpoint "${endpointId}" (known: ${PLATFORM_ENDPOINT_IDS.join(", ")})`,
        );
      }
      if (!configKeys.includes(configKey)) {
        errors.push(
          `manifest.endpointConfigKeys.${endpointId}: "${configKey}" is not a configSchema property`,
        );
      }
    }
    const healthChecks = manifest.healthCheck
      ? Array.isArray(manifest.healthCheck)
        ? manifest.healthCheck
        : [manifest.healthCheck]
      : [];
    for (const check of healthChecks) {
      const template = check.urlTemplate ?? "";
      for (const id of unknownEndpointPlaceholders(template)) {
        errors.push(
          `manifest.healthCheck: unknown endpoint "${id}" in \${endpoint:${id}} (known: ${PLATFORM_ENDPOINT_IDS.join(", ")})`,
        );
      }
      // The endpoint can be an internal host with the operator's credentials:
      // it may only be where the probe goes, never data sent elsewhere.
      if (template.includes("${endpoint:") && !ENDPOINT_URL_TEMPLATE.test(template)) {
        errors.push(
          // biome-ignore lint/suspicious/noTemplateCurlyInString: the message names the manifest syntax
          "manifest.healthCheck: ${endpoint:<id>} must be the whole URL prefix of urlTemplate, used once, followed by a path or nothing",
        );
      }
      if (Object.values(check.headers ?? {}).some((value) => value.includes("${endpoint:"))) {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the message names the manifest syntax
        errors.push("manifest.healthCheck: ${endpoint:<id>} may not appear in headers");
      }
    }
    if (manifest.runtimeDataSources && manifest.dataSources?.length) {
      errors.push(
        "manifest.dataSources must be empty when runtimeDataSources is set. The integration supplies its sources through ctx.setDataSources()",
      );
    }
    for (const ds of manifest.dataSources ?? []) {
      errors.push(...dataSourceRuleErrors(ds, manifest.domains));
    }

    return { valid: errors.length === 0, errors };
  }

  return {
    valid: false,
    errors: result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
  };
}
