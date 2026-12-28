import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyPinToManifest,
  applyPinToSource,
  decodeTransportApisLock,
  resolveTransportApisCandidate,
  transportApisLockJson,
  writePinAndLock,
  writeTransportApisLock,
} from "./pin-transport-apis";

let temporaryRoot: string | undefined;

afterEach(() => {
  if (temporaryRoot) rmSync(temporaryRoot, { recursive: true, force: true });
  temporaryRoot = undefined;
});

const LOCK = {
  schemaVersion: 1 as const,
  source: "public-transport-transport-apis" as const,
  ref: "v1",
  commit: "a".repeat(40),
  entryCount: 1,
  lockedAt: "2026-08-03T12:00:00.000Z",
  lockedBy: "tester",
  comment: "test lock",
};

describe("transport-apis pin helpers", () => {
  it("decodes and serializes a valid lock", () => {
    const decoded = decodeTransportApisLock(JSON.parse(transportApisLockJson(LOCK)));
    expect(decoded).toEqual(LOCK);
    expect(transportApisLockJson(decoded)).toContain(`"commit": "${"a".repeat(40)}"`);
  });

  it("rewrites only the pin literals", () => {
    const source = `
export const TRANSPORT_APIS_REF = "old";
export const TRANSPORT_APIS_COMMIT = "${"b".repeat(40)}";
export const TRANSPORT_APIS_LOCKED_AT = "old-time";
`;
    const updated = applyPinToSource(source, LOCK);
    expect(updated).toContain('TRANSPORT_APIS_REF = "v1"');
    expect(updated).toContain(`TRANSPORT_APIS_COMMIT = "${"a".repeat(40)}"`);
    expect(updated).toContain('TRANSPORT_APIS_LOCKED_AT = "2026-08-03T12:00:00.000Z"');
  });

  it("accepts a pin literal that is already at the requested value", () => {
    const source = `
export const TRANSPORT_APIS_REF = "v1";
export const TRANSPORT_APIS_COMMIT = "${"b".repeat(40)}";
export const TRANSPORT_APIS_LOCKED_AT = "old-time";
`;

    expect(() => applyPinToSource(source, LOCK)).not.toThrow();
  });

  it("rewrites both manifest health checks to the immutable commit", () => {
    const oldCommit = "b".repeat(40);
    const source = JSON.stringify({
      healthCheck: [
        {
          url: `https://data.jsdelivr.com/v1/packages/gh/public-transport/transport-apis@${oldCommit}`,
        },
        {
          url: `https://raw.githubusercontent.com/public-transport/transport-apis/${oldCommit}/readme.md`,
        },
      ],
    });

    const updated = applyPinToManifest(source, LOCK);
    expect(updated).not.toContain(oldCommit);
    expect(updated.match(new RegExp(LOCK.commit, "g"))).toHaveLength(2);
  });

  it("writes the lock atomically at the repository path", () => {
    temporaryRoot = mkdtempSync(join(tmpdir(), "openmapx-transport-apis-pin-"));
    mkdirSync(join(temporaryRoot, "infra", "docker"), { recursive: true });

    writeTransportApisLock(temporaryRoot, LOCK);

    expect(
      JSON.parse(
        readFileSync(join(temporaryRoot, "infra", "docker", "transport-apis.lock.json"), "utf8"),
      ),
    ).toMatchObject(LOCK);
  });

  it("restores both registry files if the final lock rename fails", () => {
    temporaryRoot = mkdtempSync(join(tmpdir(), "openmapx-transport-apis-pin-"));
    const root = temporaryRoot;
    const docker = join(root, "infra", "docker");
    const registry = join(root, "integrations", "transit-dynamic-registry");
    mkdirSync(registry, { recursive: true });
    // A directory accepts a staged sibling but cannot be replaced by a file.
    mkdirSync(join(docker, "transport-apis.lock.json"), { recursive: true });
    const originals = ["pin.ts", "manifest.json"].map((name) => {
      const bytes = readFileSync(join(__dirname, "../integrations/transit-dynamic-registry", name));
      const path = join(registry, name);
      writeFileSync(path, bytes);
      return { path, bytes };
    });

    expect(() => writePinAndLock(root, LOCK)).toThrow(/previous files restored/);
    for (const { path, bytes } of originals) expect(readFileSync(path)).toEqual(bytes);
    expect(readdirSync(registry).sort()).toEqual(["manifest.json", "pin.ts"]);
    expect(readdirSync(docker)).toEqual(["transport-apis.lock.json"]);
  });

  it("resolves a real candidate from injected repository, commit, listing, and file responses", async () => {
    const commit = "e".repeat(40);
    const fetchStub = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url === "https://api.github.com/repos/public-transport/transport-apis") {
        return new Response(JSON.stringify({ default_branch: "v1" }));
      }
      if (url.endsWith("/commits/v1")) return new Response(JSON.stringify({ sha: commit }));
      if (url.includes("data.jsdelivr.com")) {
        return new Response(
          JSON.stringify({
            files: [
              {
                name: "data",
                type: "directory",
                files: [
                  {
                    name: "de",
                    type: "directory",
                    files: [
                      { name: "hvv-hafas-mgate.json", type: "file" },
                      { name: "vrn-hafas-mgate.json", type: "file" },
                    ],
                  },
                ],
              },
            ],
          }),
        );
      }
      if (url.includes("cdn.jsdelivr.net")) {
        if (url.endsWith("vrn-hafas-mgate.json"))
          return Response.json({ options: { endpoint: 4 } });
        return new Response(
          JSON.stringify({
            name: "Example OTP",
            type: { otpGraphQl: {} },
            coverage: { realtimeCoverage: { region: ["DE"] } },
            options: { endpoint: "https://otp.example/graphql?token=private" },
          }),
        );
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const result = await resolveTransportApisCandidate(
      "tester",
      fetchStub as typeof fetch,
      () => new Date("2026-08-03T12:00:00.000Z"),
    );

    expect(result.lock).toMatchObject({
      ref: "v1",
      commit,
      entryCount: 1,
      lockedAt: "2026-08-03T12:00:00.000Z",
      lockedBy: "tester",
    });
    expect(result.protocolCounts).toEqual(new Map([["otpGraphQl", 1]]));
    expect(result.rejectedIds).toEqual(["de/vrn-hafas-mgate"]);
    expect(result.exclusionReview).toMatchObject({
      "de/hvv-hafas-mgate": "otp.example",
      "de/vrn-hafas-mgate": "endpoint rejected",
      "us/dart-hafas-mgate": "absent",
    });
    expect(result.lock).not.toHaveProperty("exclusionReview");
  });
});
