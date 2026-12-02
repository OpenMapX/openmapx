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

/**
 * The first endpoint for a capability, or null. `token` is "" when no token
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
  let endpoints: unknown;
  try {
    endpoints = JSON.parse(env[CAPABILITY_ENDPOINTS_ENV] ?? "");
  } catch {
    return null;
  }
  if (!endpoints || typeof endpoints !== "object" || Array.isArray(endpoints)) return null;
  const listed = (endpoints as Record<string, unknown>)[capability];
  if (!Array.isArray(listed)) return null;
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
