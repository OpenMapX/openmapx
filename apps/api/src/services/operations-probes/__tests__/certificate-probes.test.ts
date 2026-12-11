import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import {
  type AddressInfo,
  createServer as createTcpServer,
  type Server,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSweepHarness } from "../../__tests__/sweep-harness";
import {
  CERTIFICATE_PROBE_INTERVAL_MS,
  certificateProbeApplies,
  certificateReadings,
  createCertificateProbe,
  type PeerCertificate,
  readTraefikCertificate,
} from "../certificate-probes";

const NOW = new Date("2026-12-01T12:00:00.000Z");
const DAY = 86_400_000;
const certificate = (days: number, over: Partial<PeerCertificate> = {}): PeerCertificate => ({
  validTo: new Date(NOW.getTime() + days * DAY),
  issuer: "C=US\nO=Let's Encrypt\nCN=R11",
  subject: "CN=maps.example.org",
  ...over,
});

describe("certificateProbeApplies", () => {
  it("applies to a public domain behind the bundled Traefik only", () => {
    expect(certificateProbeApplies("maps.example.org", undefined)).toBe(true);
    expect(certificateProbeApplies("localhost", undefined)).toBe(false);
    expect(certificateProbeApplies("10.0.0.1", undefined)).toBe(false);
    expect(certificateProbeApplies("[::1]", undefined)).toBe(false);
    expect(certificateProbeApplies("::1", undefined)).toBe(false);
    expect(certificateProbeApplies("maps.example.org", "proxy")).toBe(false);
    expect(certificateProbeApplies(undefined, undefined)).toBe(false);
    expect(certificateProbeApplies("  ", undefined)).toBe(false);
  });
});

describe("certificateReadings", () => {
  const expiring = (days: number) =>
    certificateReadings(certificate(days), NOW).find(
      (reading) => reading.key === "tls-certificate-expiring",
    );

  it("grades the expiry", () => {
    expect(expiring(13)).toMatchObject({
      kind: "bad",
      rule: { raiseAfter: 2, clearAfter: 2 },
      item: {
        severity: "warning",
        source: "operations",
        title: "The TLS certificate expires in 13 days",
        action: { label: "Open Deployment", href: "/admin/system/deployment" },
      },
    });
    expect(expiring(2)).toMatchObject({ kind: "bad", item: { severity: "critical" } });
    expect(expiring(-1)).toMatchObject({
      kind: "bad",
      item: { severity: "critical", title: "The TLS certificate has expired" },
    });
    expect(expiring(15)).toMatchObject({ kind: "good", rule: { raiseAfter: 2, clearAfter: 2 } });
  });

  it("calls a certificate issued by itself untrusted", () => {
    const untrusted = (over: Partial<PeerCertificate>) =>
      certificateReadings(certificate(60, over), NOW).find(
        (reading) => reading.key === "tls-certificate-untrusted",
      );
    expect(
      untrusted({ issuer: "CN=TRAEFIK DEFAULT CERT", subject: "CN=TRAEFIK DEFAULT CERT" }),
    ).toMatchObject({
      kind: "bad",
      rule: { raiseAfter: 2, clearAfter: 2 },
      item: {
        severity: "critical",
        title: "The TLS certificate is not trusted",
        action: { label: "Open Deployment", href: "/admin/system/deployment" },
      },
    });
    expect(untrusted({})).toMatchObject({ kind: "good" });
  });

  it("reads nothing without a certificate", () => {
    expect(certificateReadings(null, NOW)).toEqual([]);
  });
});

describe("createCertificateProbe", () => {
  const settings = { domain: "maps.example.org", proxyNetwork: undefined };

  it("reads each key once per probing run and records when it checked", async () => {
    const read = vi.fn(async () => certificate(30));
    const probe = createCertificateProbe({ read, settings: () => settings });
    const harness = createSweepHarness({ now: NOW });
    const output = await probe.run({
      now: NOW,
      signal: new AbortController().signal,
      selfHosted: true,
      pause: { paused: false, since: null },
      observations: new Map(),
      itemKeys: new Set(),
    });
    expect(output.readings.filter((r) => r.key === "tls-certificate-expiring")).toEqual([
      expect.objectContaining({ kind: "good", data: { lastCheckedAt: NOW.toISOString() } }),
    ]);
    expect(output.readings.map((r) => r.key)).toEqual([
      "tls-certificate-expiring",
      "tls-certificate-untrusted",
    ]);
    expect(read).toHaveBeenCalledWith("maps.example.org", expect.any(AbortSignal));
    await harness.run([probe]);
    expect(harness.observation("tls-certificate-expiring")?.data).toEqual({
      lastCheckedAt: NOW.toISOString(),
    });
  });

  it("records a failed connection alone and opens no second connection within the hour", async () => {
    const read = vi.fn(async () => null);
    const probe = createCertificateProbe({ read, settings: () => settings });
    const output = await probe.run({
      now: NOW,
      signal: new AbortController().signal,
      selfHosted: true,
      pause: { paused: false, since: null },
      observations: new Map(),
      itemKeys: new Set(),
    });
    expect(output).toEqual({
      readings: [
        {
          key: "tls-certificate-expiring",
          kind: "data",
          data: { lastCheckedAt: NOW.toISOString() },
        },
      ],
      gone: [],
    });

    const harness = createSweepHarness({ now: NOW });
    await harness.run([probe]);
    expect(read).toHaveBeenCalledTimes(2);
    await harness.runTimes(59, [probe]);
    expect(read).toHaveBeenCalledTimes(2);
    await harness.run([probe]);
    expect(read).toHaveBeenCalledTimes(3);
    expect(CERTIFICATE_PROBE_INTERVAL_MS).toBe(3_600_000);
  });

  it("raises after two hourly readings of an expiring certificate", async () => {
    const read = vi.fn(async () => certificate(10));
    const probe = createCertificateProbe({ read, settings: () => settings });
    const harness = createSweepHarness({ now: NOW });
    await harness.runTimes(60, [probe]);
    expect(harness.raised).toEqual([]);
    await harness.run([probe]);
    expect(harness.raised.map((item) => [item.key, item.severity])).toEqual([
      ["tls-certificate-expiring", "warning"],
    ]);
  });

  it("does nothing where the probe does not apply, and forgets its items", async () => {
    const read = vi.fn(async () => certificate(1));
    const probe = createCertificateProbe({
      read,
      settings: () => ({ domain: "maps.example.org", proxyNetwork: "proxy" }),
    });
    const harness = createSweepHarness({
      now: NOW,
      items: ["tls-certificate-expiring"],
      observations: [
        { key: "tls-certificate-expiring", badCount: 3, goodCount: 0, data: { lastCheckedAt: "" } },
      ],
    });
    await harness.run([probe]);
    expect(read).not.toHaveBeenCalled();
    expect(harness.resolved).toEqual(["tls-certificate-expiring"]);
    expect(harness.observation("tls-certificate-expiring")).toBeUndefined();

    const notSelfHosted = createSweepHarness({ now: NOW, selfHosted: false });
    await notSelfHosted.run([createCertificateProbe({ read, settings: () => settings })]);
    expect(read).not.toHaveBeenCalled();
  });
});

describe("readTraefikCertificate", () => {
  let directory: string;
  let key: string;
  let cert: string;
  const servers: Server[] = [];

  const listen = (server: Server) =>
    new Promise<number>((resolve) => {
      servers.push(server);
      server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
    });
  const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

  beforeAll(() => {
    // A certificate issued by itself, as Traefik's default certificate is.
    directory = mkdtempSync(join(tmpdir(), "openmapx-tls-"));
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-subj",
        "/CN=TRAEFIK DEFAULT CERT",
        "-days",
        "30",
        "-keyout",
        join(directory, "key.pem"),
        "-out",
        join(directory, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    key = readFileSync(join(directory, "key.pem"), "utf8");
    cert = readFileSync(join(directory, "cert.pem"), "utf8");
  });

  afterAll(async () => {
    for (const server of servers) if (server.listening) await close(server);
    rmSync(directory, { recursive: true, force: true });
  });

  it("reads the certificate the server presents, without verifying it", async () => {
    let servername: string | undefined;
    const server = createTlsServer(
      {
        key,
        cert,
        // Called during the handshake, before the client can close the connection.
        SNICallback: (name, callback) => {
          servername = name;
          callback(null, undefined);
        },
      },
      (socket) => socket.end(),
    );
    const port = await listen(server);
    const read = await readTraefikCertificate("maps.example.org", new AbortController().signal, {
      host: "127.0.0.1",
      port,
    });
    const expected = new X509Certificate(cert);
    expect(read).toEqual({
      validTo: expected.validToDate,
      issuer: "CN=TRAEFIK DEFAULT CERT",
      subject: "CN=TRAEFIK DEFAULT CERT",
    });
    expect(servername).toBe("maps.example.org");
    expect(certificateReadings(read, new Date())).toContainEqual(
      expect.objectContaining({ key: "tls-certificate-untrusted", kind: "bad" }),
    );
  });

  it("gives null for a closed port", async () => {
    const server = createTcpServer();
    const port = await listen(server);
    await close(server);
    await expect(
      readTraefikCertificate("maps.example.org", new AbortController().signal, {
        host: "127.0.0.1",
        port,
      }),
    ).resolves.toBeNull();
  });

  it("gives null and closes the connection when the handshake does not finish in time", async () => {
    let accepted: Socket | undefined;
    let closedByPeer!: () => void;
    const closed = new Promise<void>((resolve) => {
      closedByPeer = resolve;
    });
    // Accepts the connection and never answers the handshake.
    const server = createTcpServer((socket) => {
      accepted = socket;
      socket.on("close", () => closedByPeer());
      // Read and drop the client's hello, so the client's close is seen.
      socket.resume();
    });
    const port = await listen(server);
    const started = Date.now();
    const read = await readTraefikCertificate("maps.example.org", new AbortController().signal, {
      host: "127.0.0.1",
      port,
      timeoutMs: 200,
    });
    expect(read).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
    await closed;
    expect(accepted?.destroyed).toBe(true);
  });

  it("gives null at once for an aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      readTraefikCertificate("maps.example.org", controller.signal, { host: "127.0.0.1", port: 1 }),
    ).resolves.toBeNull();
  });
});
