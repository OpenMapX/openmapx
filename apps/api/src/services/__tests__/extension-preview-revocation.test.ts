import { describe, expect, it, vi } from "vitest";

vi.mock("../extension-store", () => ({
  getKillSwitch: async () => ({
    removed: new Map(),
    critical: new Map(),
    stale: true,
    unverified: true,
  }),
}));

import { ExtensionPreflightError } from "../extension-errors";
import { assertNotRevoked } from "../extension-preview";

describe("execution-time revocation admission", () => {
  it("refuses execution when the revocation list cannot be verified", async () => {
    const result = assertNotRevoked("maps", "1.0.0");
    await expect(result).rejects.toBeInstanceOf(ExtensionPreflightError);
    await expect(result).rejects.toMatchObject({ code: "EXTENSION_REVOCATION_UNVERIFIED" });
  });
});
