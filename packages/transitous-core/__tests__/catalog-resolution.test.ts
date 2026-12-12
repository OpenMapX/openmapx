import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { resolveGbfsCatalogCandidate } from "../src/catalog-resolution.js";

describe("resolveGbfsCatalogCandidate", () => {
  it("pins the resolved immutable registry, hash, and country counts", async () => {
    const csv =
      "Country Code,Name,Location,System ID,URL,Auto-Discovery URL,Supported Versions,Authentication Info URL\nDE,One,Berlin,one,https://one.test,https://one.test/gbfs.json,2.3,\nAT,Two,Vienna,two,https://two.test,https://two.test/gbfs.json,3.0,\n";
    const sha = "e".repeat(40);
    const fetchStub = async (input: string | URL | Request): Promise<Response> =>
      String(input).includes("api.github.com")
        ? new Response(JSON.stringify({ sha }))
        : new Response(csv);
    const result = await resolveGbfsCatalogCandidate(
      "tester",
      fetchStub as typeof fetch,
      () => new Date("2026-07-15T12:00:00.000Z"),
    );
    expect(result.lock).toMatchObject({
      commit: sha,
      url: `https://raw.githubusercontent.com/MobilityData/gbfs/${sha}/systems.csv`,
      sha256: createHash("sha256").update(csv).digest("hex"),
      lockedAt: "2026-07-15T12:00:00.000Z",
    });
    expect(Object.fromEntries(result.countryCounts)).toEqual({ de: 1, at: 1 });
  });

  it("bounds upstream commit metadata before it can become a proposal", async () => {
    const fetchStub = async (input: string | URL | Request) =>
      String(input).includes("api.github.com")
        ? new Response(" ".repeat(65536) + JSON.stringify({ sha: "e".repeat(40) }))
        : new Response(
            "Country Code,Name,Location,System ID,URL,Auto-Discovery URL,Supported Versions,Authentication Info URL\n",
          );
    await expect(resolveGbfsCatalogCandidate("fixture", fetchStub as typeof fetch)).rejects.toThrow(
      /byte limit/,
    );
  });
});
