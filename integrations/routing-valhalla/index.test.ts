import { integrationManifestSchema } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  fakeHttpClient,
} from "@openmapx/integration-framework/testing";
import { afterEach, expect, it, vi } from "vitest";
import { setup } from "./index.js";
import manifest from "./manifest.json";

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["", "", false],
  ["", "leftover-key", false],
  ["https://api-eu.stadiamaps.com", "  ", false],
  ["https://api.stadiamaps.com", "test-key", false],
  ["http://valhalla:8002", "", true],
] as const)("registers only usable Valhalla endpoints (%s)", (endpoint, apiKey, usable) => {
  vi.stubEnv("VALHALLA_URL", "");
  const http = fakeHttpClient(() => {
    throw new Error("unexpected request");
  });
  const ctx = createMockIntegrationContext({
    id: manifest.id,
    manifest: integrationManifestSchema.parse(manifest),
    config: { endpoint, apiKey, controlledEndpoint: endpoint },
    http,
  });
  setup(ctx);
  expect(ctx.registered.routing).toHaveLength(usable ? 1 : 0);
  expect(http.calls).toHaveLength(0);
});
