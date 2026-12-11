import z from "zod/v4";
import { capabilityNameErrors } from "./capabilities";
import {
  DATABASE_PRIVILEGE_PATTERN,
  DATABASE_ROLE_NAME_PATTERN,
  DATABASE_SCHEMA_NAME_PATTERN,
  DEVICE_PATH_PATTERN,
  HOST_PATH_MAX_LENGTH,
  HOST_PATH_PATTERN,
  isReservedDatabaseName,
} from "./grants";
import { componentIdSchema, reservedIdError } from "./identifiers";
import { platformVersionSchema } from "./platform";
import { isValidSecretKey, SECRET_KEY_RE } from "./secret-key";
import { semverSchema } from "./semver";
import { checkManifestSandbox, isComposeVarReference } from "./service-policy";
import type { ManifestProvenance, ServiceManifest, ServiceRequests } from "./service-types";

const IMAGE_REGEX = /^[a-z0-9]([a-z0-9._\-/])*$/;
const TAG_REGEX = /^[a-zA-Z0-9._-]+$/;
const IMAGE_DIGEST_REGEX = /^sha256:[a-f0-9]{64}$/;
/** Bounded references derived from trusted manifest/release image fields.
 * Parsing is data validation, never permission to choose or pull an image. */
export const serviceImageReferenceSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    const [reference = "", digest, ...extra] = value.split("@"),
      colon = reference.lastIndexOf(":"),
      tagged = colon > reference.lastIndexOf("/"),
      repository = tagged ? reference.slice(0, colon) : reference,
      tag = tagged ? reference.slice(colon + 1) : undefined,
      withoutRegistryPort = repository.replace(/^([^/]+):[0-9]{1,5}\//, "$1/");
    return (
      extra.length === 0 &&
      IMAGE_REGEX.test(withoutRegistryPort) &&
      (tag === undefined || TAG_REGEX.test(tag)) &&
      (digest === undefined || IMAGE_DIGEST_REGEX.test(digest))
    );
  });
const VOLUME_NAME_REGEX = /^openmapx-[a-z0-9-]+$/;
const ABSOLUTE_PATH_REGEX = /^\/[^\s]+$/;
const PATH_PREFIX_REGEX = /^\/[a-zA-Z0-9._\-/]*$/;
const REGISTRATION_ID_REGEX = /^[a-z0-9][a-z0-9-]*$/;
// A DNS-label-shaped name; the renderer prefixes it to `openmapx-private-<name>`.
const PRIVATE_NETWORK_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const CONFIG_PROPERTY_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** PostgreSQL role/database names passed as individual docker-compose argv values. */
export const POSTGRES_IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;

/** Shared literal-only contract for pg_dump backup metadata. */
export function isSafePostgresIdentifier(value: unknown): value is string {
  return typeof value === "string" && POSTGRES_IDENTIFIER_REGEX.test(value);
}

function isValidHostname(value: string): boolean {
  if (value.length === 0 || value.length > 253) return false;
  const labels = value.split(".");
  return labels.every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
  );
}

function isValidHostnameTemplate(value: string): boolean {
  const token = "{domain}";
  const first = value.indexOf(token);
  if (first !== -1 && value.indexOf(token, first + token.length) !== -1) return false;
  const candidate = value.replace(token, "example.invalid").replace(/\.$/, "");
  return isValidHostname(candidate);
}

// Services loaded from the first-party services/ tree may request a bind mount
// from one of these special host sources. Manifests from cloned community repos
// are rejected by post-parse validation and cannot use them. Keep this list
// tight — each entry is a security boundary.
export const SPECIAL_BIND_SOURCES = new Set<string>(["@docker-socket"]);

// `@service:<slug>:<rel-path>` is a parameterized special source: built-in
// services may mount a file from another built-in service's directory. Useful
// for shared config (e.g. pelias-placeholder + pelias-pip mount pelias's
// `config/pelias.json` without duplicating it). The renderer enforces that
// `<rel-path>` doesn't traverse out of the named service's directory.
export const SERVICE_BIND_SOURCE_PREFIX = "@service:";
const SERVICE_BIND_SOURCE_REGEX = /^@service:[a-z0-9][a-z0-9-]*:[^\s]+$/;

export function isServiceBindSource(s: string): boolean {
  return SERVICE_BIND_SOURCE_REGEX.test(s);
}

// `@infra:<rel-path>` resolves against `infra/docker/`, the compose-file
// directory. Built-in only; used by data-manager to share `infra/docker/data/`
// with consumer services that bind the same base via their `consumes:` mount.
export const INFRA_BIND_SOURCE_PREFIX = "@infra:";
const INFRA_BIND_SOURCE_REGEX = /^@infra:[^\s]+$/;

export function isInfraBindSource(s: string): boolean {
  return INFRA_BIND_SOURCE_REGEX.test(s);
}

// Linux capabilities allowed for declaration. Restricted to a known set so
// community services can't smuggle arbitrary strings into docker compose.
const ALLOWED_CAPS = new Set([
  "AUDIT_WRITE",
  "CHOWN",
  "DAC_OVERRIDE",
  "DAC_READ_SEARCH",
  "FOWNER",
  "FSETID",
  "IPC_LOCK",
  "KILL",
  "MKNOD",
  "NET_ADMIN",
  "NET_BIND_SERVICE",
  "NET_RAW",
  "SETFCAP",
  "SETGID",
  "SETPCAP",
  "SETUID",
  "SYS_ADMIN",
  "SYS_CHROOT",
  "SYS_PTRACE",
  "SYS_TIME",
]);

function pathHasParentEscape(path: string): boolean {
  return path.split("/").includes("..");
}

const healthcheckSchema = z.object({
  type: z.enum(["http", "tcp", "exec"]),
  path: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  command: z.union([z.array(z.string()), z.string()]).optional(),
  interval: z.string().optional(),
  timeout: z.string().optional(),
  retries: z.number().int().min(0).optional(),
  startPeriod: z.string().optional(),
});

const portMappingSchema = z.object({
  container: z.number().int().min(1).max(65535),
  host: z.number().int().min(1).max(65535),
  protocol: z.enum(["tcp", "udp"]).optional(),
  // A literal IP address: the renderer places it in a Compose short-syntax port.
  bindAddress: z.union([z.ipv4(), z.ipv6()]).optional(),
});

const additionalRouteSchema = z
  .object({
    pathPrefix: z.string().regex(PATH_PREFIX_REGEX).optional(),
    path: z.string().regex(PATH_PREFIX_REGEX).optional(),
    middleware: z.array(z.string()).optional(),
  })
  .refine(
    (v) => Boolean(v.pathPrefix) !== Boolean(v.path),
    "exactly one of 'pathPrefix' or 'path' must be set on each additional route",
  );

const proxyHostSchema = z.object({
  default: z.string().refine(isValidHostnameTemplate, "must be a valid hostname template"),
  configKey: z
    .string()
    .regex(CONFIG_PROPERTY_KEY_REGEX, "must be a config property key")
    .optional(),
});

const proxyExposureSchema = z
  .strictObject({
    enabled: z.boolean(),
    host: proxyHostSchema.optional(),
    pathPrefix: z.string().regex(PATH_PREFIX_REGEX).optional(),
    stripPrefix: z.boolean().optional(),
    middleware: z.array(z.string()).optional(),
    priority: z.number().int().min(0).max(1_000_000).optional(),
    additionalRoutes: z.array(additionalRouteSchema).optional(),
  })
  .refine(
    (proxy) => !(proxy.stripPrefix && proxy.host && !proxy.pathPrefix),
    "stripPrefix requires pathPrefix when proxy.host is set",
  );

const exposureSchema = z.object({
  hostPorts: z.array(portMappingSchema).optional(),
  proxy: proxyExposureSchema.optional(),
});

const volumeSchema = z.object({
  name: z.string().regex(VOLUME_NAME_REGEX, "must start with 'openmapx-'"),
  mountAt: z
    .string()
    .regex(ABSOLUTE_PATH_REGEX, "must be absolute")
    .refine((p) => !pathHasParentEscape(p), "must not contain '..'"),
  readOnly: z.boolean().optional(),
  backup: z.boolean().optional(),
  backupMode: z.enum(["tar", "pg_dump"]).optional(),
});

// Instance ids end up in on-disk hardlink target paths (data/<consumer-id>/
// <type>/<instance>/) so they share the same slug shape as service ids.
const INSTANCE_ID_REGEX = /^[a-z0-9][a-z0-9-]*$/;
const TARGET_FILENAME_REGEX = /^[a-zA-Z0-9._-]+$/;

const consumesSchema = z.object({
  type: z.string().min(1),
  instance: z.string().regex(INSTANCE_ID_REGEX, "must be lowercase, hyphen-separated").optional(),
  mountAt: z
    .string()
    .regex(ABSOLUTE_PATH_REGEX, "must be absolute")
    .refine((p) => !pathHasParentEscape(p), "must not contain '..'"),
  targetFilename: z
    .string()
    .regex(TARGET_FILENAME_REGEX, "must be a filename, not a path")
    .refine((name) => name !== "." && name !== "..", "must be a filename, not a path")
    .optional(),
  readOnly: z.boolean().optional(),
  required: z.boolean().optional(),
});

const producesSchema = z.object({
  type: z.string().min(1),
  instance: z.string().regex(INSTANCE_ID_REGEX, "must be lowercase, hyphen-separated").optional(),
  sourceDir: z.string().min(1),
});

// Matches a fully-substituted Docker Compose variable reference:
// `${VAR}`, `${VAR:-default}`, `${VAR:?error message}`, or `$VAR`. Bind mount
// sources/targets that use this form are passed through to the Compose parser
// at stack-up time — ops-agent uses this for its host-path-agreeing mount pairs
// so the operator can set OPENMAPX_HOST_DIR in `.env` without re-rendering
// the manifest. The `:?…` error-on-unset form is allowed to contain spaces
// inside the braces so operators get a readable message instead of a cryptic
// compose error.
const bindMountSchema = z
  .object({
    source: z
      .string()
      .min(1)
      .refine((s) => {
        if (SPECIAL_BIND_SOURCES.has(s)) return true;
        if (isServiceBindSource(s)) {
          // Validate the embedded path part doesn't try to escape the named service.
          const path = s.slice(SERVICE_BIND_SOURCE_PREFIX.length).split(":").slice(1).join(":");
          if (!path || path.startsWith("/")) return false;
          return !pathHasParentEscape(path);
        }
        if (isInfraBindSource(s)) {
          const path = s.slice(INFRA_BIND_SOURCE_PREFIX.length);
          if (!path || path.startsWith("/")) return false;
          return !pathHasParentEscape(path);
        }
        if (isComposeVarReference(s)) {
          // Compose-variable pass-through — rendered verbatim, no '..'/traversal
          // analysis possible because the path is resolved at stack-up time.
          return !pathHasParentEscape(s);
        }
        if (s.startsWith("@")) return false; // unknown special source
        if (s.startsWith("/")) return false; // absolute paths forbidden
        if (pathHasParentEscape(s)) return false;
        return true;
        // biome-ignore lint/suspicious/noTemplateCurlyInString: error message documents literal compose-substitution syntax (${VAR}, ${VAR:-default}), not JS template placeholders
      }, "source must be a relative path (no '..', no absolute paths), a known special source (@docker-socket, @service:<slug>:<rel-path>, @infra:<rel-path>), or a Compose-variable reference (${VAR}, ${VAR:-default})"),
    target: z
      .string()
      .min(1)
      .refine((p) => {
        // Compose-variable reference at the start → pass-through. Even so we
        // forbid `..` anywhere in the string so a malicious default can't
        // traverse out of the container root.
        if (isComposeVarReference(p)) return !pathHasParentEscape(p);
        if (!ABSOLUTE_PATH_REGEX.test(p)) return false;
        return !pathHasParentEscape(p);
      }, "must be absolute or a Compose-variable reference, and must not contain '..'"),
    readOnly: z.boolean().optional(),
    // Optional bind mounts are silently dropped from the rendered compose when
    // the host-side source file/directory is absent at render time. Used for
    // operator-supplied secrets (e.g. an age private key for Transitous): the
    // manifest declares the contract once, but the mount only materialises
    // after the operator drops the file at the documented path. Without this,
    // docker-compose would create the missing source as an empty host
    // directory and shadow `/secrets/<file>` inside the container.
    //
    // Limitations: the renderer can only check existence for sources that
    // resolve to a concrete host path at render time. `$VAR`-prefixed sources
    // are substituted by docker-compose at stack-up time, so `optional` on
    // those is rejected here — there's no host path to stat.
    optional: z.boolean().optional(),
    // A file the container rewrites (valhalla.json): it gets a writable copy
    // at this `@infra:data/...` path, seeded from the release's file or an
    // operator's override, and is never imported as an override itself.
    writableCopy: z
      .string()
      .refine((copy) => {
        if (!copy.startsWith(`${INFRA_BIND_SOURCE_PREFIX}data/`)) return false;
        return !pathHasParentEscape(copy.slice(INFRA_BIND_SOURCE_PREFIX.length));
      }, "writableCopy must be an @infra:data/<rel-path> without '..'")
      .optional(),
  })
  .refine(
    (bm) => !(bm.optional && isComposeVarReference(bm.source)),
    "optional: true is not supported with Compose-variable sources — the host path is unknown until stack-up time",
  )
  .refine(
    (bm) =>
      bm.writableCopy === undefined ||
      (bm.readOnly === false &&
        !bm.optional &&
        !bm.source.startsWith("@") &&
        !isComposeVarReference(bm.source)),
    "writableCopy needs a writable, non-optional mount of the service's own file",
  );

const dependsOnSchema = z.object({
  service: z.string(),
  condition: z.enum(["service_started", "service_healthy"]).optional(),
});

// Helper images the `services build` handler runs (never deployed). Digest is
// mandatory so a build host and a serving host on the same revision run the
// exact same tooling.
const buildImageSchema = z.object({
  image: z.string().regex(IMAGE_REGEX, "must be lowercase, no tag suffix (use 'tag' field)"),
  tag: z.string().regex(TAG_REGEX),
  digest: z.string().regex(IMAGE_DIGEST_REGEX, "must be a sha256 OCI manifest digest"),
});

// Strict: a field OpenMapX decides, such as the container name, is refused
// rather than silently dropped.
const containerSchema = z.strictObject({
  image: z.string().regex(IMAGE_REGEX, "must be lowercase, no tag suffix (use 'tag' field)"),
  tag: z.string().regex(TAG_REGEX),
  digest: z.string().regex(IMAGE_DIGEST_REGEX, "must be a sha256 OCI manifest digest").optional(),
  expose: z.array(z.number().int().min(1).max(65535)).optional(),
  networkAliases: z
    .array(
      z.string().regex(/^[a-zA-Z0-9]([a-zA-Z0-9._-]*[a-zA-Z0-9])?$/, "must be a valid DNS label"),
    )
    .optional(),
  command: z.union([z.array(z.string()), z.string()]).optional(),
  entrypoint: z.union([z.array(z.string()), z.string()]).optional(),
  environment: z.record(z.string(), z.string()).optional(),
  envFile: z
    .array(
      z
        .string()
        .min(1)
        .refine((s) => !pathHasParentEscape(s), "must not contain '..'")
        .refine((s) => !s.startsWith("/"), "must be a relative path under infra/docker/"),
    )
    .optional(),
  workingDir: z.string().optional(),
  user: z.string().optional(),
  shmSize: z.string().optional(),
  capAdd: z
    .array(z.string())
    .refine(
      (caps) => caps.every((c) => ALLOWED_CAPS.has(c)),
      "capAdd entries must be a known Linux capability (uppercase, e.g. NET_ADMIN)",
    )
    .optional(),
  capDrop: z
    .array(z.string())
    .refine((caps) => caps.every((c) => ALLOWED_CAPS.has(c) || c === "ALL"), "unknown capability")
    .optional(),
  devices: z
    .array(
      z
        .string()
        .max(255)
        .regex(DEVICE_PATH_PATTERN)
        // One device has one grant id, so it has one spelling.
        .refine(
          (path) => !path.endsWith("/") && !path.includes("//"),
          "must be normalized, without '//' or a trailing '/'",
        ),
    )
    .optional(),
  gpu: z
    .object({
      driver: z.string().default("nvidia"),
      count: z.union([z.number().int().positive(), z.literal("all")]).default("all"),
      capabilities: z.array(z.string()).default(["gpu"]),
    })
    .optional(),
  privileged: z.boolean().optional(),
  networkMode: z.enum(["bridge", "host"]).optional(),
  memory: z.string().optional(),
  restart: z.enum(["no", "on-failure", "always", "unless-stopped"]).optional(),
  stopGracePeriod: z
    .string()
    .regex(/^(\d+(h|m|s|ms))+$/, "a duration such as 30s, 5m or 1m30s")
    .optional(),
  healthcheck: healthcheckSchema.optional(),
  dependsOn: z.array(dependsOnSchema).optional(),
  logging: z
    .object({ driver: z.string(), options: z.record(z.string(), z.string()).optional() })
    .optional(),
});

const envVarSchema = z.object({
  name: z.string(),
  required: z.boolean().optional(),
  description: z.string().optional(),
  default: z.string().optional(),
});

const uiSchema = z.object({
  icon: z.string().optional(),
  category: z.string().optional(),
});

/**
 * Declaration of subject data held by a service.  The declaration is kept
 * deliberately small: legal meaning belongs to the central privacy
 * catalogue, while a service only says how its persistence is reached.
 */
export const serviceSubjectDataSchema = z
  .object({
    storesPersonalData: z.boolean(),
    strategy: z.enum(["collector", "operator_task", "not_personal"]),
    registrationIds: z.array(z.string().regex(REGISTRATION_ID_REGEX)).max(64),
    operatorInstructions: z.string().min(1).max(2_000).nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.storesPersonalData && value.strategy === "not_personal") {
      ctx.addIssue({
        code: "custom",
        path: ["strategy"],
        message: "personal data cannot be not_personal",
      });
    }
    if (
      value.storesPersonalData &&
      value.strategy === "collector" &&
      value.registrationIds.length === 0
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["registrationIds"],
        message: "collector needs a registration id",
      });
    }
    if (
      value.storesPersonalData &&
      value.strategy === "operator_task" &&
      !value.operatorInstructions
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["operatorInstructions"],
        message: "operator_task needs instructions",
      });
    }
    if (
      !value.storesPersonalData &&
      (value.registrationIds.length > 0 || value.operatorInstructions)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["registrationIds"],
        message: "non-personal service cannot declare subject data",
      });
    }
  });
export type ServiceSubjectData = z.infer<typeof serviceSubjectDataSchema>;

// Capability declaration — accepts either a bare string (the common case)
// or `{ capability, metadata? }`. The `metadata` slot is reserved for future
// runtime layers (region routing, per-mode capability selection, etc.); the
// platform doesn't read it today.
const providesEntrySchema = z.union([
  z.string().min(1),
  z.object({
    capability: z.string().min(1),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
]);

/** Service config keys are UPPER_SNAKE and name the variable `SERVICE_<ID>_<KEY>` as is. */
const SERVICE_CONFIG_KEY_REGEX = /^[A-Z][A-Z0-9_]*$/;

const configSchema = z
  .object({
    type: z.literal("object"),
    properties: z.record(
      z.string().regex(SERVICE_CONFIG_KEY_REGEX, "service config keys must be UPPER_SNAKE"),
      z.unknown(),
    ),
    required: z.array(z.string()).optional(),
    additionalProperties: z.boolean().optional(),
  })
  .passthrough();

/** The variable the platform fills with a requested role's connection URL when the role names none. */
export const DEFAULT_DATABASE_CONNECTION_KEY = "DATABASE_URL";

const hostPathRequestSchema = z.strictObject({
  source: z
    .string()
    .max(HOST_PATH_MAX_LENGTH)
    .regex(HOST_PATH_PATTERN, "must be an absolute host path"),
  // A `:` would read as a mount option in Compose's short volume syntax.
  target: z
    .string()
    .regex(ABSOLUTE_PATH_REGEX, "must be absolute")
    .refine(
      (path) => !path.includes(":") && !path.endsWith("/") && !path.includes("//"),
      "must be a normalized path without ':', '//' or a trailing '/'",
    ),
  readOnly: z.boolean(),
});

const databaseRoleRequestSchema = z.strictObject({
  name: z.string().regex(DATABASE_ROLE_NAME_PATTERN, "must be a lowercase PostgreSQL role name"),
  privileges: z
    .array(z.string().regex(DATABASE_PRIVILEGE_PATTERN, "unknown database privilege"))
    .max(16),
  connectionKey: z.string().regex(SERVICE_CONFIG_KEY_REGEX).optional(),
});

/** Capabilities a community service asks the operator to grant. */
export const serviceRequestsSchema = z.strictObject({
  hostPaths: z.array(hostPathRequestSchema).min(1).max(16).optional(),
  platformServices: z.array(componentIdSchema).min(1).max(16).optional(),
  reachableByPlatform: z.boolean().optional(),
  peerServices: z.boolean().optional(),
  database: z.strictObject({ roles: z.array(databaseRoleRequestSchema).min(1).max(8) }).optional(),
});

const serviceManifestShape = {
  id: componentIdSchema,
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().optional(),
  author: z.string().optional(),
  license: z.string().optional(),
  homepage: z.string().url().optional(),
  documentation: z.string().url().optional(),
  /** Display label. Store trust comes from digest pins, never from this field. */
  quality: z.enum(["built-in", "community"]),
  // Minimum extension protocol (checked against PLATFORM_VERSION).
  platform: platformVersionSchema.optional(),

  container: containerSchema,

  provides: z.array(providesEntrySchema).optional(),
  consumes: z.array(consumesSchema).optional(),
  produces: z.array(producesSchema).optional(),
  selectionDependencies: z
    .array(componentIdSchema)
    .refine((ids) => new Set(ids).size === ids.length, "must not contain duplicates")
    .optional(),
  privateNetworks: z
    .array(z.string().regex(PRIVATE_NETWORK_REGEX, "must be a private network name"))
    .min(1)
    .refine((names) => new Set(names).size === names.length, "must not contain duplicates")
    .optional(),
  platformNetwork: z.boolean().optional(),

  configSchema: configSchema.optional(),
  envVars: z.array(envVarSchema).optional(),

  // Postgres schema this service owns and migrates itself, idempotently, on boot
  // (CREATE SCHEMA/TABLE IF NOT EXISTS under its own DB role). Declaration only —
  // the platform applies no migration and grants nothing. The pattern is the one
  // a role's `create-schema` privilege accepts, and it stays within PostgreSQL's
  // 63-byte limit, so the stored name is never silently truncated.
  ownsSchema: z
    .string()
    .regex(
      DATABASE_SCHEMA_NAME_PATTERN,
      "must be a lowercase Postgres identifier that starts with a letter and has at most 63 characters",
    )
    .optional(),

  volumes: z.array(volumeSchema).optional(),
  bindMounts: z.array(bindMountSchema).optional(),
  exposure: exposureSchema.optional(),
  requests: serviceRequestsSchema.optional(),

  buildCommand: z.string().optional(),
  buildImages: z.record(componentIdSchema, buildImageSchema).optional(),

  ui: uiSchema.optional(),
  subjectData: serviceSubjectDataSchema.optional(),
};

/** A built-in service manifest. Unknown top-level keys are refused. */
export const serviceManifestSchema = z.strictObject(serviceManifestShape);

/**
 * A third-party service manifest: it states the extension protocol it was
 * written for and a semantic version, and may only call itself `community`.
 */
export const communityServiceManifestSchema = serviceManifestSchema
  .omit({ buildCommand: true, buildImages: true })
  .extend({
    version: semverSchema,
    platform: platformVersionSchema,
    quality: z.literal("community"),
  });

export interface ManifestValidationResult {
  valid: boolean;
  errors: string[];
}

function hasCommunityBindMountEntries(raw: unknown, provenance: ManifestProvenance): boolean {
  if (provenance.firstParty || !raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const bindMounts = (raw as Record<string, unknown>).bindMounts;
  return Array.isArray(bindMounts) && bindMounts.length > 0;
}

function hasDotSegment(path: string): boolean {
  return path.split("/").some((segment) => segment === "." || segment === "..");
}

function duplicateErrors(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const reported = new Set<string>();
  const errors: string[] = [];
  for (const value of values) {
    if (seen.has(value) && !reported.has(value)) {
      errors.push(`requests: duplicate "${value}"`);
      reported.add(value);
    }
    seen.add(value);
  }
  return errors;
}

function requestErrors(
  requests: ServiceRequests,
  configProps: Record<string, unknown>,
  provenance: ManifestProvenance,
): string[] {
  // Built-in services already hold these capabilities through their bind
  // mounts, networks and roles; a second way to say the same thing would
  // have to be kept consistent with the first.
  if (provenance.firstParty) return ["requests: built-in services use their existing fields"];
  const errors: string[] = [];
  const hostPaths = requests.hostPaths ?? [];
  if (hostPaths.some((path) => hasDotSegment(path.source) || hasDotSegment(path.target))) {
    errors.push("requests.hostPaths: paths must not contain '.' or '..' segments");
  }
  errors.push(...duplicateErrors(hostPaths.map((path) => path.target)));
  errors.push(...duplicateErrors(requests.platformServices ?? []));
  const roles = requests.database?.roles ?? [];
  errors.push(...duplicateErrors(roles.map((role) => role.name)));
  const connectionKeys = new Set<string>();
  for (const role of roles) {
    errors.push(...duplicateErrors(role.privileges));
    if (isReservedDatabaseName(role.name)) {
      errors.push(`requests.database: role "${role.name}" is a reserved name`);
    }
    const key = role.connectionKey ?? DEFAULT_DATABASE_CONNECTION_KEY;
    if (connectionKeys.has(key)) {
      errors.push(`requests.database: role "${role.name}" needs its own connectionKey`);
    }
    connectionKeys.add(key);
    // The platform writes the role's connection URL into this variable, so an
    // operator-set value of the same name would silently lose to it.
    if (Object.hasOwn(configProps, key)) {
      errors.push(
        `requests.database: "${key}" is filled by the platform and must not be a configSchema property`,
      );
    }
  }
  return errors;
}

export function validateServiceManifest(
  raw: unknown,
  provenance: ManifestProvenance,
): ManifestValidationResult {
  const result = (
    provenance.firstParty ? serviceManifestSchema : communityServiceManifestSchema
  ).safeParse(raw);
  if (!result.success) {
    // A refused record key reports only "Invalid key in record"; name the rule it broke.
    const errors: string[] = [];
    for (const issue of result.error.issues) {
      if (!provenance.firstParty && issue.code === "unrecognized_keys" && !issue.path.length) {
        const fields = ["buildCommand", "buildImages"].filter((key) => issue.keys.includes(key));
        if (fields.length) {
          for (const field of fields)
            errors.push(
              `community_build_forbidden: ${field} is only available to built-in services`,
            );
          for (const key of issue.keys)
            if (!fields.includes(key)) errors.push(`: Unrecognized key: ${JSON.stringify(key)}`);
          continue;
        }
      }
      errors.push(
        `${issue.path.join(".")}: ${issue.code === "invalid_key" ? issue.issues.map((inner) => inner.message).join("; ") : issue.message}`,
      );
    }
    if (hasCommunityBindMountEntries(raw, provenance)) {
      errors.unshift(
        "community_bind_mount_forbidden: bindMounts are not allowed for community services; request host directories with requests.hostPaths",
      );
    }
    return {
      valid: false,
      errors,
    };
  }
  const m = result.data as ServiceManifest;
  const errors: string[] = [];
  const reserved = !provenance.firstParty && reservedIdError(m.id);
  if (reserved) errors.push(reserved);
  errors.push(...checkManifestSandbox(m, provenance));

  if (m.selectionDependencies?.includes(m.id)) {
    errors.push(`selectionDependencies: service "${m.id}" must not reference itself`);
  }

  const proxyHost = m.exposure?.proxy?.host;
  if (proxyHost?.configKey) {
    const properties = m.configSchema ? (m.configSchema.properties as Record<string, unknown>) : {};
    const field = properties[proxyHost.configKey];
    if (
      !field ||
      typeof field !== "object" ||
      (field as Record<string, unknown>).type !== "string" ||
      (field as Record<string, unknown>)["x-openmapx-secret"] === true
    ) {
      errors.push(
        `exposure.proxy.host.configKey: "${proxyHost.configKey}" must name a declared non-secret string configSchema field`,
      );
    }
  }

  for (const volume of m.volumes ?? []) {
    if (volume.backup === true && !volume.backupMode) {
      errors.push(`volumes: backup: true requires backupMode on "${volume.name}"`);
    }
    if (volume.backupMode && volume.backup !== true) {
      errors.push(`volumes: backupMode requires backup: true on "${volume.name}"`);
    }
    if (volume.backupMode === "pg_dump") {
      for (const key of ["POSTGRES_USER", "POSTGRES_DB"] as const) {
        if (!isSafePostgresIdentifier(m.container.environment?.[key])) {
          errors.push(
            `volumes: pg_dump backupMode requires ${key} to be a safe literal PostgreSQL identifier`,
          );
        }
      }
    }
  }

  // A secret field's key name becomes a filename under the generated-secrets
  // directory, a Docker secret target and a `<KEY>_FILE` env name at render
  // time. Manifests can be third-party, so a path-shaped or otherwise unsafe
  // key must never load — rejecting here keeps every downstream consumer from
  // having to re-derive the rule.
  const configProps = m.configSchema ? (m.configSchema.properties as Record<string, unknown>) : {};
  for (const [key, def] of Object.entries(configProps)) {
    if (!def || typeof def !== "object") continue;
    if ((def as Record<string, unknown>)["x-openmapx-secret"] !== true) continue;
    if (!isValidSecretKey(key)) {
      errors.push(
        `configSchema: secret field name "${key}" must match ${SECRET_KEY_RE} (1-64 characters of letters, digits, "_" or "-")`,
      );
    }
  }

  if (!provenance.firstParty && m.ownsSchema && isReservedDatabaseName(m.ownsSchema)) {
    errors.push(`ownsSchema: "${m.ownsSchema}" is a reserved name`);
  }
  if (m.requests) errors.push(...requestErrors(m.requests, configProps, provenance));

  // A service can ship multiple `produces` entries for the same `type` only
  // when each carries a distinct `instance` id. Same (type, instance) pair
  // twice is always a mistake — it'd give two source dirs for the same
  // logical dataset. The default-instance entry counts as `instance: undefined`
  // and may appear at most once per type.
  const seenProduces = new Set<string>();
  for (const p of m.produces ?? []) {
    const key = `${p.type}\u0000${p.instance ?? ""}`;
    if (seenProduces.has(key)) {
      errors.push(
        p.instance
          ? `produces: duplicate (type "${p.type}", instance "${p.instance}") — each producer instance must be unique`
          : `produces: duplicate default-instance entry for type "${p.type}" — declare distinct \`instance\` ids when shipping multiple instances`,
      );
    }
    seenProduces.add(key);
  }

  // A bare name a third party introduces would collide with a future
  // well-known capability or data type.
  if (!provenance.firstParty) errors.push(...capabilityNameErrors(m));

  return { valid: errors.length === 0, errors };
}

export {
  databaseRequestProblems,
  MAX_DATABASE_ROLE_SCHEMAS,
  MAX_DATABASE_ROLE_SEARCH_PATH,
  type PlannedDatabaseRole,
  planDatabaseRoles,
  USABLE_PLATFORM_SCHEMAS,
} from "./database-requests";
export { assertValidSecretKey, isValidSecretKey, SECRET_KEY_RE } from "./secret-key";
export type { Grant, GrantKind, GrantRisk } from "./service-grants";
export {
  COMMUNITY_SAFE_CAPS,
  deriveGrants,
  describeGrants,
  hostPathProblems,
  missingGrants,
} from "./service-grants";
export {
  checkManifestSandbox,
  isComposeVarReference,
  RESERVED_NETWORK_NAME_PREFIX,
} from "./service-policy";
export * from "./service-types";
