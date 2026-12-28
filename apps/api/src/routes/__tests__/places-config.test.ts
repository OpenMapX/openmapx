import { expect, it, vi } from "vitest";

// Keep the intentionally failed import out of the running route fixture.
it("rejects an unbounded enrichment setting during route initialization", async () => {
  vi.stubEnv("OPENMAPX_PLACE_ENRICH_CONCURRENCY", "Infinity");
  try {
    await expect(import("../places.js")).rejects.toThrow(
      /OPENMAPX_PLACE_ENRICH_CONCURRENCY.*finite/,
    );
  } finally {
    vi.unstubAllEnvs();
  }
});
