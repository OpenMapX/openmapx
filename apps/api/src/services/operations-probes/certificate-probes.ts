import { isIP } from "node:net";
import { connect } from "node:tls";
import { services as coreServices } from "@openmapx/core/server";
import type { KeyRule, Reading } from "../attention-observations";
import type { Probe, ProbeOutput, SweepContext } from "../operations-sweep";
import { OPERATIONS_ITEM_TEXT, operationsItem } from "./item-text";

/** The certificate is read at most this often. */
export const CERTIFICATE_PROBE_INTERVAL_MS = 3_600_000;

export interface PeerCertificate {
  validTo: Date;
  issuer: string;
  subject: string;
}

const EXPIRING = "tls-certificate-expiring";
const UNTRUSTED = "tls-certificate-untrusted";
const CERTIFICATE_RULE: KeyRule = { raiseAfter: 2, clearAfter: 2 };
const DAY_MS = 86_400_000;
const WARNING_MS = 14 * DAY_MS;
const CRITICAL_MS = 3 * DAY_MS;
const CONNECT_TIMEOUT_MS = 10_000;
const TLS_PORT = 443;

const EMPTY: ProbeOutput = { readings: [], gone: [] };

/**
 * Whether the bundled Traefik terminates TLS for a public name: a domain is
 * set, it is neither `localhost` nor an IP address, and no external proxy
 * network routes instead.
 */
export function certificateProbeApplies(
  domain: string | undefined,
  proxyNetwork: string | undefined,
): boolean {
  const name = domain?.trim().toLowerCase();
  if (!name || name === "localhost") return false;
  if (isIP(name.replace(/^\[(.*)\]$/, "$1")) !== 0) return false;
  return !proxyNetwork?.trim();
}

/**
 * The readings of a certificate read from Traefik: expiring when it is valid
 * for less than 14 days (critical below 3 days or once expired), untrusted
 * when it is issued by itself, as Traefik's default certificate is.
 */
export function certificateReadings(certificate: PeerCertificate | null, now: Date): Reading[] {
  if (certificate === null) return [];
  const left = certificate.validTo.getTime() - now.getTime();
  const readings: Reading[] = [];
  if (left < WARNING_MS) {
    const days = left <= 0 ? -1 : Math.ceil(left / DAY_MS);
    const text = OPERATIONS_ITEM_TEXT[EXPIRING]({ days });
    readings.push({
      key: EXPIRING,
      kind: "bad",
      rule: CERTIFICATE_RULE,
      item: operationsItem(EXPIRING, left < CRITICAL_MS ? "critical" : "warning", {
        ...text,
        detail: `Valid until ${certificate.validTo.toISOString()}.`,
      }),
    });
  } else {
    readings.push({ key: EXPIRING, kind: "good", rule: CERTIFICATE_RULE });
  }
  if (certificate.issuer === certificate.subject) {
    readings.push({
      key: UNTRUSTED,
      kind: "bad",
      rule: CERTIFICATE_RULE,
      item: operationsItem(UNTRUSTED, "critical", OPERATIONS_ITEM_TEXT[UNTRUSTED]()),
    });
  } else {
    readings.push({ key: UNTRUSTED, kind: "good", rule: CERTIFICATE_RULE });
  }
  return readings;
}

/**
 * The certificate Traefik presents for `domain`, read over the shared
 * network without verifying it; null when the connection fails, times out
 * after ten seconds or is aborted. `target` replaces Traefik's address and
 * the timeout, for tests.
 */
export function readTraefikCertificate(
  domain: string,
  signal: AbortSignal,
  target: { host?: string; port?: number; timeoutMs?: number } = {},
): Promise<PeerCertificate | null> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(null);
      return;
    }
    const socket = connect({
      host: target.host ?? coreServices.serviceNetworkAlias("traefik"),
      port: target.port ?? TLS_PORT,
      servername: domain,
      rejectUnauthorized: false,
    });
    let settled = false;
    const finish = (value: PeerCertificate | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      socket.destroy();
      resolve(value);
    };
    const abort = () => finish(null);
    const timer = setTimeout(abort, target.timeoutMs ?? CONNECT_TIMEOUT_MS);
    timer.unref();
    signal.addEventListener("abort", abort, { once: true });
    socket.once("error", abort);
    socket.once("secureConnect", () => {
      const certificate = socket.getPeerX509Certificate();
      finish(
        certificate
          ? {
              validTo: certificate.validToDate,
              issuer: certificate.issuer,
              subject: certificate.subject,
            }
          : null,
      );
    });
  });
}

export interface CertificateSettings {
  domain: string | undefined;
  proxyNetwork: string | undefined;
}

/** The deployment's domain and external proxy network; an invalid network still counts as set. */
function readCertificateSettings(): CertificateSettings {
  let proxyNetwork: string | undefined;
  try {
    proxyNetwork = coreServices.readExternalProxyNetwork();
  } catch {
    proxyNetwork = process.env.OPENMAPX_PROXY_NETWORK;
  }
  return { domain: process.env.DOMAIN, proxyNetwork };
}

function lastCheckedAt(context: SweepContext): number | null {
  const data = context.observations.get(EXPIRING)?.data;
  if (!data || typeof data !== "object") return null;
  const value = (data as Record<string, unknown>).lastCheckedAt;
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

/**
 * The probe that raises `tls-certificate-expiring` and
 * `tls-certificate-untrusted`, reading the certificate at most hourly.
 * Where the bundled Traefik does not terminate TLS, its items are gone.
 */
export function createCertificateProbe(
  deps: {
    read?: (domain: string, signal: AbortSignal) => Promise<PeerCertificate | null>;
    settings?: () => CertificateSettings;
  } = {},
): Probe {
  const read = deps.read ?? readTraefikCertificate;
  const settings = deps.settings ?? readCertificateSettings;
  return {
    name: "certificate",
    prefixes: [EXPIRING, UNTRUSTED],
    async run(context) {
      if (!context.selfHosted) return EMPTY;
      const { domain, proxyNetwork } = settings();
      if (!domain || !certificateProbeApplies(domain, proxyNetwork)) {
        const stored = new Set([...context.observations.keys(), ...context.itemKeys]);
        return { readings: [], gone: [EXPIRING, UNTRUSTED].filter((key) => stored.has(key)) };
      }
      const checked = lastCheckedAt(context);
      if (checked !== null && context.now.getTime() - checked < CERTIFICATE_PROBE_INTERVAL_MS)
        return EMPTY;
      const certificate = await read(domain.trim(), context.signal);
      const data = { lastCheckedAt: context.now.toISOString() };
      if (certificate === null)
        return { readings: [{ key: EXPIRING, kind: "data", data }], gone: [] };
      const readings = certificateReadings(certificate, context.now).map((reading) =>
        reading.key === EXPIRING && reading.kind !== "data" ? { ...reading, data } : reading,
      );
      return { readings, gone: [] };
    },
  };
}
