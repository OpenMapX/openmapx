/** No application service may hold host Docker authority. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Host state, relative to the checkout. */
const HOST_STATE = "infra/docker/state";

/** The API service, the one service that may mount the integration store. */
const API_SERVICE = "api";
/** The part of host state the API may mount, read-only: the integrations the operator installed. */
const HOST_INTEGRATION_STORE = `${HOST_STATE}/host/custom-integrations`;
/** The installation records of those integrations, which the API reads, read-only, to verify them. */
const HOST_INTEGRATION_RECORDS = `${HOST_STATE}/host/integrations`;
/**
 * What only data-manager mounts: its own private control records, and the
 * lease directory it shares with the host.
 */
const DATA_MANAGER_STATE = new Set([`${HOST_STATE}/data-manager/control`, `${HOST_STATE}/leases`]);
/** Traefik reads, read-only, its dynamic directory and its static file in the applied generation. */
const TRAEFIK_FILES = new Set([
  `${HOST_STATE}/host/traefik/dynamic`,
  `${HOST_STATE}/host/configuration/current/traefik/traefik.yml`,
]);
/** The web app reads, read-only, the update status the release helper writes. */
const WEB_SERVICE = "web";
const UPDATE_STATUS_STATE = `${HOST_STATE}/web`;

/**
 * Secret files with a fixed set of holders. No other service may mount one,
 * alone or inside a wider mount.
 */
const SECRET_HOLDERS: Readonly<Record<string, readonly string[]>> = {
  "infra/docker/secrets/data-manager-api-token": ["data-manager", API_SERVICE],
  "infra/docker/secrets/data-manager-host-cli-token": ["data-manager"],
  "infra/docker/secrets/conditions-administration-token": [API_SERVICE],
  "infra/docker/secrets/postgres-api-password": ["postgis", API_SERVICE],
  "infra/docker/secrets/postgres-data-manager-password": ["postgis", "data-manager"],
};
/** Any data-manager caller token, including one of a caller that does not exist. */
const DATA_MANAGER_TOKEN = /^infra\/docker\/secrets\/data-manager-.+-token$/;

/** The role each service connects to the platform database as, and that role's password file. */
const DATABASE_ROLE_OF_SERVICE: Readonly<Record<string, { role: string; password: string }>> = {
  [API_SERVICE]: { role: "openmapx_api", password: "infra/docker/secrets/postgres-api-password" },
  "data-manager": {
    role: "openmapx_data_manager",
    password: "infra/docker/secrets/postgres-data-manager-password",
  },
};
const SUPERUSER_DATABASE_URL = /postgres(?:ql)?:\/\/postgres[:@]/;
/** A Compose reference to the superuser's password: `$POSTGRES_PASSWORD` or `${POSTGRES_PASSWORD…}`. */
const SUPERUSER_PASSWORD_REFERENCE = /\$\{?POSTGRES_PASSWORD(?![A-Za-z0-9_])/;

/**
 * Where a bind source resolves in the checkout, as a normalized relative path
 * (`..` when it leaves the checkout), or `null` when it cannot be known here:
 * another Compose variable anywhere in it, or an absolute host path.
 */
function checkoutPath(serviceId: string, source: string): string | null {
  const within = (...parts: string[]) => posix.normalize(posix.join(...parts)).replace(/\/+$/, "");
  // Compose expands host variables before mounting, including OPENMAPX_HOST_DIR.
  if (source.includes("$")) return null;
  if (source.startsWith("/")) return null;
  if (source.startsWith("@infra:")) return within("infra/docker", source.slice("@infra:".length));
  if (source.startsWith("@service:")) {
    const rest = source.slice("@service:".length);
    const colon = rest.indexOf(":");
    return colon < 0 ? null : within("services", rest.slice(0, colon), rest.slice(colon + 1));
  }
  return within("services", serviceId, source);
}

/**
 * Whether a checkout path holds host state: the state directory or
 * anything below it, a directory containing it (up to the checkout and
 * beyond), or one of the dot entries in `infra/docker` (generations, `.env`).
 */
function reachesHostState(path: string): boolean {
  const containsState =
    path === "." ||
    path === ".." ||
    path.startsWith("../") ||
    `${HOST_STATE}/`.startsWith(`${path}/`);
  return (
    containsState ||
    path === HOST_STATE ||
    path.startsWith(`${HOST_STATE}/`) ||
    path.startsWith("infra/docker/.")
  );
}

/** Directories whose production TypeScript must not invoke Docker directly. */
const PRODUCTION_SOURCE_ROOTS = ["apps", join("services", "data-manager", "src")];

const DOCKER_INVOCATION =
  /\b(?:execa|execFile|execFileSync|spawn|spawnSync|exec)\s*\(\s*(['"`])docker\1/;

/**
 * Exclusive access to targets is held in the host lease store only. The
 * shared admission directory on the data volume, which every role could write,
 * must not come back in code, tests, manifests or scripts.
 */
const SHARED_ADMISSION_DIRECTORY = [".admin", "target", "control"].join("-");
const ADMISSION_SCAN_ROOTS = ["apps", "services", "packages", "scripts"];
const ADMISSION_SCAN_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".js",
  ".mjs",
  ".json",
  ".sh",
  ".yml",
  ".yaml",
  ".toml",
];

const IGNORABLE_STAT_ERRORS = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);

function isExcludedCocoaPodsDir(root: string, path: string): boolean {
  // CocoaPods dependencies include header links into local build products.
  return path === join(root, "apps", "mobile", "ios", "Pods");
}

function safeStat(path: string): ReturnType<typeof statSync> | null {
  try {
    return statSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && IGNORABLE_STAT_ERRORS.has(code)) return null;
    throw error;
  }
}

function walkAll(root: string, directory: string): string[] {
  const files: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return files;
  }
  for (const name of entries) {
    const path = join(directory, name);
    if (isExcludedCocoaPodsDir(root, path)) continue;
    const stats = safeStat(path);
    if (!stats) continue;
    if (stats.isDirectory()) {
      if (["node_modules", "dist", ".turbo", ".next", "coverage"].includes(name)) continue;
      files.push(...walkAll(root, path));
    } else if (ADMISSION_SCAN_EXTENSIONS.some((extension) => name.endsWith(extension))) {
      files.push(path);
    }
  }
  return files;
}

export interface AuthorityViolation {
  file: string;
  detail: string;
}

function walk(root: string, directory: string): string[] {
  const files: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return files;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === "__tests__" || name === "dist") continue;
    const path = join(directory, name);
    if (isExcludedCocoaPodsDir(root, path)) continue;
    const stats = safeStat(path);
    if (!stats) continue;
    if (stats.isDirectory()) {
      files.push(...walk(root, path));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      files.push(path);
    }
  }
  return files;
}

function serviceManifests(root: string): string[] {
  const servicesDir = join(root, "services");
  let entries: string[];
  try {
    entries = readdirSync(servicesDir);
  } catch {
    return [];
  }
  return entries
    .map((name) => join(servicesDir, name, "service.json"))
    .filter((path) => {
      try {
        return statSync(path).isFile();
      } catch {
        return false;
      }
    });
}

/**
 * Every service ID this gate names in its rules and exceptions. A rule keyed
 * by an ID no manifest has silently never applies, so a renamed or removed
 * service must fail the gate instead.
 */
const NAMED_SERVICE_IDS = [
  ...new Set([
    API_SERVICE,
    "data-manager",
    "postgis",
    "traefik",
    ...Object.values(SECRET_HOLDERS).flat(),
    ...Object.keys(DATABASE_ROLE_OF_SERVICE),
  ]),
].sort();

/** The service IDs this gate names that have no `services/<id>/service.json` under `root`. */
export function findUnknownNamedServices(
  root: string = ROOT,
  serviceIds: readonly string[] = NAMED_SERVICE_IDS,
): AuthorityViolation[] {
  const known = new Set(serviceManifests(root).map((path) => basename(dirname(path))));
  return serviceIds
    .filter((serviceId) => !known.has(serviceId))
    .map((serviceId) => ({
      file: "scripts/check-ops-authority.ts",
      detail: `names service "${serviceId}", which has no services/${serviceId}/service.json`,
    }));
}

export function findAuthorityViolations(root: string = ROOT): AuthorityViolation[] {
  const violations: AuthorityViolation[] = [];

  for (const manifestPath of serviceManifests(root)) {
    const serviceId = relative(root, dirname(manifestPath)).replace(/^.*[/\\]/s, "");
    const text = readFileSync(manifestPath, "utf8");
    const manifest = JSON.parse(text) as {
      container?: { environment?: Record<string, unknown>; expose?: number[] };
      bindMounts?: Array<{
        source?: unknown;
        target?: unknown;
        readOnly?: unknown;
        writableCopy?: unknown;
      }>;
    };
    const file = relative(root, manifestPath);
    const mounts = (manifest.bindMounts ?? []).map((mount) => ({
      source: typeof mount.source === "string" ? mount.source : "",
      target: typeof mount.target === "string" ? mount.target : "",
    }));

    if (
      serviceId === "ops-agent" ||
      manifest.container?.expose?.includes(4300) ||
      /OPS_AGENT_|"DOCKER_CONFIG"/.test(text)
    )
      violations.push({ file, detail: "declares a host control listener or Docker configuration" });
    // Data-manager tokens and database role passwords stay with their holders.
    for (const { source } of mounts) {
      const path = checkoutPath(serviceId, source);
      if (path === null) continue;
      if (DATA_MANAGER_TOKEN.test(path) && !(path in SECRET_HOLDERS))
        violations.push({
          file,
          detail: `service "${serviceId}" mounts an unknown data-manager token (${source})`,
        });
      for (const [secret, holders] of Object.entries(SECRET_HOLDERS)) {
        const name = posix.basename(secret);
        if (path === secret && !holders.includes(serviceId))
          violations.push({ file, detail: `service "${serviceId}" mounts ${name} (${source})` });
        else if (secret.startsWith(`${path}/`) || path === "." || path.startsWith(".."))
          violations.push({
            file,
            detail: `service "${serviceId}" reaches ${name} through ${source}`,
          });
      }
    }

    // Only PostGIS itself uses the database superuser; the API and
    // data-manager connect as their own roles.
    if (serviceId !== "postgis" && SUPERUSER_DATABASE_URL.test(text))
      violations.push({
        file,
        detail: `service "${serviceId}" connects to PostgreSQL as the superuser`,
      });
    // Nor does any other service receive its password, under any name: a
    // service with its own database (Nominatim) gets its own password.
    if (serviceId !== "postgis" && SUPERUSER_PASSWORD_REFERENCE.test(text))
      violations.push({
        file,
        detail: `service "${serviceId}" receives the PostgreSQL superuser password`,
      });
    // A missing URL would fall back to the code's superuser default.
    const database = DATABASE_ROLE_OF_SERVICE[serviceId];
    const environment = manifest.container?.environment;
    if (database !== undefined && manifest.container !== undefined) {
      const url = environment?.DATABASE_URL;
      if (typeof url !== "string" || !url.startsWith(`postgresql://${database.role}@`))
        violations.push({
          file,
          detail: `service "${serviceId}" must connect to PostgreSQL as ${database.role}, without a password in the URL`,
        });
      const own = mounts.find(
        (mount) => checkoutPath(serviceId, mount.source) === database.password,
      );
      if (own === undefined || environment?.DATABASE_PASSWORD_FILE !== own.target)
        violations.push({
          file,
          detail: `service "${serviceId}" must read its database password from its own mounted ${posix.basename(database.password)}`,
        });
    }

    for (const mount of manifest.bindMounts ?? []) {
      const source = typeof mount.source === "string" ? mount.source : "";
      const target = typeof mount.target === "string" ? mount.target : "";
      // Bind mounts are read-only unless a manifest says otherwise.
      const readOnly = mount.readOnly !== false;

      // A writable copy is what the container mounts, read-write, in place
      // of its source: it must stay out of host state as well.
      if (mount.writableCopy !== undefined) {
        const copy = typeof mount.writableCopy === "string" ? mount.writableCopy : "";
        const path = copy.startsWith("@infra:") ? checkoutPath(serviceId, copy) : null;
        if (path === null || reachesHostState(path)) {
          violations.push({
            file: relative(root, manifestPath),
            detail: `service "${serviceId}" has a writable copy outside the data directory (${copy})`,
          });
        }
      }

      const isSocket =
        source === "@docker-socket" ||
        [source, target].some((path) => path.includes("docker.sock"));
      if (isSocket) {
        violations.push({
          file: relative(root, manifestPath),
          detail: `service "${serviceId}" mounts the Docker socket`,
        });
      }
      if (target.includes("OPENMAPX_HOST_DIR")) {
        violations.push({
          file,
          detail: `service "${serviceId}" uses OPENMAPX_HOST_DIR in a mount target`,
        });
      }
      // Protected host state (job journal, configuration candidates, privacy
      // scratch, stores). The API reads integration files, records, community manifests and selection, Traefik its own
      // files, web the update status and Data Manager its applied plan and host status.
      if (source !== "@docker-socket") {
        const path = checkoutPath(serviceId, source);
        if (path === null) {
          violations.push({
            file: relative(root, manifestPath),
            detail: `service "${serviceId}" mounts a host path this gate cannot place in the checkout (${source})`,
          });
        } else if (
          (path === "infra/docker/backups" || path.startsWith("infra/docker/backups/")) &&
          !(serviceId === API_SERVICE && path === "infra/docker/backups" && readOnly)
        ) {
          violations.push({
            file: relative(root, manifestPath),
            detail: `service "${serviceId}" exceeds read-only API backup access (${source})`,
          });
        } else if (
          reachesHostState(path) &&
          !(
            serviceId === API_SERVICE &&
            (path === HOST_INTEGRATION_STORE ||
              path === HOST_INTEGRATION_RECORDS ||
              path === `${HOST_STATE}/host/community` ||
              path === `${HOST_STATE}/host/extensions` ||
              path === `${HOST_STATE}/host-status` ||
              path === `${HOST_STATE}/host/release-updates` ||
              path === `${HOST_STATE}/host/backup-status` ||
              path === `${HOST_STATE}/api/selection`) &&
            readOnly
          ) &&
          !(
            serviceId === API_SERVICE &&
            !readOnly &&
            ((path === `${HOST_STATE}/api/erasure` && target === "/var/lib/openmapx/erasure") ||
              (path === `${HOST_STATE}/api/runtime` && target === "/var/lib/openmapx/runtime"))
          ) &&
          !(serviceId === "traefik" && TRAEFIK_FILES.has(path) && readOnly) &&
          !(serviceId === WEB_SERVICE && path === UPDATE_STATUS_STATE && readOnly) &&
          !(
            serviceId === "data-manager" &&
            readOnly &&
            (path === `${HOST_STATE}/data-manager/applied` || path === `${HOST_STATE}/host-status`)
          ) &&
          !(serviceId === "data-manager" && DATA_MANAGER_STATE.has(path))
        ) {
          violations.push({
            file: relative(root, manifestPath),
            detail: `service "${serviceId}" mounts protected host state (${source})`,
          });
        }
      }
      if ([source, target].some((path) => /DOCKER_CONFIG|\/\.docker(?:\/|$)/.test(path))) {
        violations.push({
          file: relative(root, manifestPath),
          detail: `service "${serviceId}" mounts Docker credentials`,
        });
      }
    }
  }

  for (const sourceRoot of PRODUCTION_SOURCE_ROOTS) {
    for (const file of walk(root, join(root, sourceRoot))) {
      const contents = readFileSync(file, "utf8");
      if (/\b4300\b|OPS_AGENT_|\/v1\/operations\b/.test(contents))
        violations.push({
          file: relative(root, file),
          detail: "exposes or references the host control listener",
        });
      if (DOCKER_INVOCATION.test(contents)) {
        violations.push({
          file: relative(root, file),
          detail: "invokes the Docker CLI directly",
        });
      }
    }
  }

  for (const scanRoot of ADMISSION_SCAN_ROOTS) {
    for (const file of walkAll(root, join(root, scanRoot))) {
      const contents = readFileSync(file, "utf8");
      if (
        scanRoot === "services" &&
        /\.(?:ya?ml|toml|json)$/.test(file) &&
        /(?:^|[{,])\s*["']?docker["']?\s*:|providers\.docker\b|unix:\/\/\/var\/run\/docker\.sock/m.test(
          contents,
        )
      ) {
        violations.push({
          file: relative(root, file),
          detail: "Service configuration declares a Docker provider",
        });
      }
      if (contents.includes(SHARED_ADMISSION_DIRECTORY)) {
        violations.push({
          file: relative(root, file),
          detail: `names the removed shared admission directory ${SHARED_ADMISSION_DIRECTORY}`,
        });
      }
    }
  }

  return violations;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/^.*[/\\]/, ""))) {
  const violations = [...findUnknownNamedServices(), ...findAuthorityViolations()];
  if (violations.length > 0) {
    console.error("Host-authority policy violations:");
    for (const violation of violations) {
      console.error(`  ${violation.file}: ${violation.detail}`);
    }
    console.error(
      "Fix: Move Docker, registry, or host-control operations into the host CLI (`packages/cli`) and host timers; application services must never mount the Docker socket, read registry credentials, or expose a host control listener.",
    );
    process.exit(1);
  }
  console.log("Application services have no Docker authority.");
}
