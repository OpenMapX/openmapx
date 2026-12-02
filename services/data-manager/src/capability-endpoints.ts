import { readFileSync } from "node:fs";

/** Set by the platform's render on data-manager: who provides what data-manager consumes. */
const CAPABILITY_ENDPOINTS_ENV = "OPENMAPX_CAPABILITY_ENDPOINTS";
const SERVICE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TOKEN_FILE = /^\/run\/secrets\/capability-[a-f0-9]{32}$/;

export interface ConsumedEndpoint {
  serviceId: string;
  url: string;
  token: string;
}

interface RenderedEndpoint {
  serviceId: string;
  url: string;
  tokenFile?: string;
}

const warned = new WeakMap<(message: string) => void, Set<string>>();

function warnOnce(warn: (message: string) => void, key: string, message: string): void {
  const seen = warned.get(warn) ?? new Set<string>();
  warned.set(warn, seen);
  if (seen.has(key)) return;
  seen.add(key);
  warn(message);
}

/**
 * Only the form the platform renders: the provider's own network alias and a
 * port, and a token file among the container's secrets. The provider is an
 * extension's service, so nothing it could have placed here is followed.
 */
function renderedEndpoint(value: unknown): RenderedEndpoint | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { serviceId, url, tokenFile, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return null;
  if (typeof serviceId !== "string" || !SERVICE_ID.test(serviceId) || serviceId.length > 64)
    return null;
  const port =
    typeof url === "string" ? /^http:\/\/openmapx-([a-z0-9-]+):(\d{1,5})$/.exec(url) : null;
  if (!port || port[1] !== serviceId || Number(port[2]) < 1 || Number(port[2]) > 65_535)
    return null;
  if (tokenFile !== undefined && (typeof tokenFile !== "string" || !TOKEN_FILE.test(tokenFile)))
    return null;
  return { serviceId, url: url as string, ...(tokenFile ? { tokenFile } : {}) };
}

/** The variable's map of capability to entries; throws, naming the problem, on any other shape. */
function renderedEndpoints(rendered: string): Record<string, unknown[]> {
  const refuse = (reason: string) =>
    new Error(
      `${CAPABILITY_ENDPOINTS_ENV} is not the JSON the platform renders: ${reason}. Apply the data-manager service again to render it`,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(rendered);
  } catch {
    throw refuse("it is not JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw refuse("it is not an object");
  for (const [name, entries] of Object.entries(parsed)) {
    if (!Array.isArray(entries)) throw refuse(`"${name}" is not a list`);
    if (entries.some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry)))
      throw refuse(`an entry of "${name}" is not an object`);
  }
  return parsed as Record<string, unknown[]>;
}

/**
 * The first endpoint for a capability, or null. Throws when the variable is
 * set but is not the platform's JSON, so data-manager does not start with a
 * feed silently switched off. `token` is "" when no token
 * file is named. The token file is read here, when the endpoint is asked for,
 * and its value goes nowhere but the returned object.
 */
export function consumedEndpoint(
  capability: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    readFile?: (path: string) => string;
    warn?: (message: string) => void;
  },
): ConsumedEndpoint | null {
  const env = options?.env ?? process.env;
  const warn = options?.warn ?? ((message: string) => console.warn(message));
  const readFile = options?.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const rendered = env[CAPABILITY_ENDPOINTS_ENV];
  // Absent only outside the platform (a development run); the platform always
  // renders the variable, so anything else that does not parse is a broken
  // render, and consuming nothing would hide it.
  if (rendered === undefined) return null;
  const listed = renderedEndpoints(rendered)[capability];
  if (!listed) return null;
  const usable = listed.map(renderedEndpoint);
  if (usable.some((endpoint) => endpoint === null))
    warnOnce(
      warn,
      `${capability}:refused`,
      `${capability}: ignoring an endpoint of unexpected form`,
    );
  const valid = usable.filter((endpoint): endpoint is RenderedEndpoint => endpoint !== null);
  const [first] = valid;
  if (!first) return null;
  if (valid.length > 1)
    warnOnce(
      warn,
      `${capability}:several`,
      `${capability}: ${valid.length} services provide it; using ${first.serviceId}`,
    );
  let token = "";
  if (first.tokenFile) {
    try {
      token = readFile(first.tokenFile).trim();
    } catch {
      warnOnce(
        warn,
        `${capability}:token`,
        `${capability}: the token file of ${first.serviceId} is unreadable; reading without a token`,
      );
    }
  }
  return { serviceId: first.serviceId, url: first.url, token };
}
