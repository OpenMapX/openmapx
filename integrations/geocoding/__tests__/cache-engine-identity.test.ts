import { setOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { afterEach, expect, it } from "vitest";
import { geocodingCacheIdentity } from "../cache-identity";

afterEach(() => setOsmQueryEngineState(null));
it("geocoding cache identity changes when the engine order changes", () => {
  const ctx = createMockIntegrationContext();
  const engines = [
    { serviceId: "regol-server", url: "http://regol:8080" },
    { serviceId: "overpass", url: "http://overpass:80" },
  ];
  setOsmQueryEngineState({ selectionVerified: true, engines, allowPublicOverpass: false });
  const first = geocodingCacheIdentity(ctx);
  setOsmQueryEngineState({
    selectionVerified: true,
    engines: [...engines].reverse(),
    allowPublicOverpass: false,
  });
  expect(geocodingCacheIdentity(ctx)).not.toBe(first);
  setOsmQueryEngineState({ selectionVerified: true, engines: [], allowPublicOverpass: false });
  expect(geocodingCacheIdentity(ctx)).not.toBe(first);
});
