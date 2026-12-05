import { vi } from "vitest";

/** Use real HTTP policy/lifecycle code with deterministic DNS and each suite's fetch fixture. */
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "1.1.1.1", family: 4 }] }));
vi.mock("@openmapx/core/http/safe-download", async (original) => {
  const actual = await original<typeof import("@openmapx/core/http/safe-download")>();
  return {
    ...actual,
    createPinnedFetchTransport: (
      options: Parameters<typeof actual.createPinnedFetchTransport>[0] = {},
    ) =>
      actual.createPinnedFetchTransport({
        ...options,
        createDispatcher: () => ({ close: async () => {}, destroy: async () => {} }),
        fetchImplementation: (input, { dispatcher: _dispatcher, ...init }) =>
          globalThis.fetch(input, init),
      }),
  };
});
