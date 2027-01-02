import { afterEach, expect, it, vi } from "vitest";
import { integrationRecipients, recipientState, sentTo } from "../integration-recipients";
import { installProviderAccess, type ProviderSnapshot } from "../provider-access";

const owner = {
  id: "harbours",
  isBuiltIn: false,
  config: { apiKey: "" } as Record<string, unknown>,
  manifest: {
    id: "harbours",
    dataSources: [
      { sourceId: "harbour-api", requiredConfigKeys: ["apiKey"] },
      { sourceId: "harbour-list", requests: "fixed" },
      { sourceId: "sea-survey", requests: "none" },
      { sourceId: "harbour-tiles", endUserExposure: "direct" },
    ],
  },
  strings: { en: { dataSources: { "harbour-api": { dataSent: "The place you open" } } } },
} as unknown as Parameters<typeof recipientState>[0];

let release = () => {};
function access(snapshot: Partial<ProviderSnapshot>) {
  release = installProviderAccess(() => ({
    revision: "",
    ready: true,
    localOnly: false,
    denied: new Set(),
    blocked: new Set(),
    enabled: new Set(["harbours"]),
    ...snapshot,
  }));
}
afterEach(() => {
  release();
  vi.restoreAllMocks();
});

it("lists everyone an extension's server or browser code asks", () => {
  expect(integrationRecipients(owner).map((source) => source.sourceId)).toEqual([
    "harbour-api",
    "harbour-list",
    "harbour-tiles",
  ]);
  expect(sentTo(owner, "harbour-api")).toEqual({ en: "The place you open" });
  expect(sentTo(owner, "harbour-list")).toEqual({});
});

it("says why a recipient is not asked", () => {
  const keyed = { sourceId: "harbour-api", requiredConfigKeys: ["apiKey"] };
  access({});
  expect(recipientState(owner, keyed)).toBe("unconfigured");
  const configured = { ...owner, config: { apiKey: "account" } };
  expect(recipientState(configured, keyed)).toBe("active");
  access({ denied: new Set(["harbour-api"]) });
  expect(recipientState(configured, keyed)).toBe("excluded");
  access({ localOnly: true });
  expect(recipientState(configured, keyed)).toBe("excluded");
});

it("names no supplier of a runtime catalogue, whose server gets the requests in its place", () => {
  const supplier = { sourceId: "supplier", name: "Supplier", endUserExposure: "server-only" };
  const tiles = { sourceId: "tiles", name: "Tiles", endUserExposure: "direct" };
  const catalogue = {
    id: "catalogue",
    isBuiltIn: false,
    config: {},
    strings: {},
    manifest: { runtimeDataSources: true, dataSources: [supplier, tiles] },
  } as unknown as Parameters<typeof integrationRecipients>[0];
  // Its browser code can still contact one directly.
  expect(integrationRecipients(catalogue)).toEqual([tiles]);
});
