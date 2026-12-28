import {
  beginPlaceResolverStaging,
  commitPlaceResolverStaging,
  registerPlaceResolver,
  restorePlaceResolvers,
  rollbackPlaceResolverStaging,
  snapshotPlaceResolvers,
} from "@openmapx/place-ids";
import { expect, it, vi } from "vitest";
import {
  loadDestinationFacts,
  projectDestination,
  projectJourney,
  projectSavedRow,
} from "../destination-projection";
import { ownedPlaceResolver } from "../place-resolver-owners";

vi.mock("../../integration-host", () => ({
  getAllIntegrations: () => [
    {
      id: "transit-motis",
      enabled: true,
      providers: new Map([
        [
          "transit",
          [
            { prefix: "mo:", attribution: [{ sourceId: "transitous" }] },
            { prefix: "ms:", attribution: [{ sourceId: "motis" }] },
          ],
        ],
      ]),
      manifest: { dataSources: [{ sourceId: "transitous" }, { sourceId: "motis" }] },
    },
    {
      id: "transit-other",
      enabled: true,
      providers: new Map([["transit", [{ prefix: "other:" }]]]),
      manifest: { dataSources: [{ sourceId: "gtfs" }] },
    },
    {
      id: "knowledge-ourairports",
      enabled: true,
      manifest: { dataSources: [{ sourceId: "ourairports" }] },
    },
    {
      enabled: true,
      manifest: {
        dataSources: [
          { sourceId: "openstreetmap" },
          { sourceId: "permitted" },
          { sourceId: "gtfs", dataUseClass: "restricted" },
          { sourceId: "blocked", redistribution: { sourceData: "no" } },
          { sourceId: "gated" },
        ],
      },
    },
    { enabled: false, manifest: { dataSources: [{ sourceId: "disabled" }] } },
  ],
}));
vi.mock("../data-use-policy", () => ({ getGatedSourceIdsSync: () => new Set(["gated"]) }));

const point = { lat: 50, lng: 6, placeId: "osm:node/9" };
it.each(["mo:stop42", "oa:CGN", "osm:node/9"])(
  "retains a private saved identity and uncredited input for %s",
  async (placeId) => {
    const input = { ...point, placeId, name: "My stop" };
    const facts = await loadDestinationFacts();
    expect(projectDestination(input, facts, "private")).toMatchObject(input);
    expect(projectDestination(input, facts, "public")?.name).toBe("");
  },
);

it("keeps an opaque private reference without granting rights to share an unknown scheme", async () => {
  const input = { ...point, placeId: "custom-school:101", name: "School" };
  const facts = await loadDestinationFacts();
  expect(projectDestination(input, facts, "private")?.placeId).toBe(input.placeId);
  expect(projectDestination(input, facts, "public")).toMatchObject({ placeId: null, name: "" });
  expect(projectDestination({ ...input, placeId: "other:101" }, facts, "private")).toMatchObject({
    placeId: null,
    name: "",
  });
});

it("isolates unknown contributor formats without exposing unverified provider data", async () => {
  const row = {
    ...point,
    name: "Private",
    address: "Street",
    note: "Keep me",
    fieldContributors: JSON.parse('{"future":[]}'),
  };
  const facts = await loadDestinationFacts();
  expect(projectSavedRow(row, facts)).toMatchObject({
    note: "Keep me",
    lat: 50,
    lng: 6,
    name: "",
    address: null,
    placeId: null,
    fieldContributors: null,
  });
  expect(row.name).toBe("Private");
});
it("checks each prefix against its own publisher even on a shared integration", async () => {
  const facts = await loadDestinationFacts();
  const gated = { ...facts, denied: new Set([...facts.denied, "transitous"]) };
  const project = (placeId: string) =>
    projectDestination({ ...point, placeId, name: "Stop" }, gated, "private")?.placeId;
  expect(project("mo:42")).toBeNull();
  expect(project("ms:42")).toBe("ms:42");
});
it("takes the resolver owner from the active registration across a staged reload", async () => {
  const snapshot = snapshotPlaceResolvers();
  const resolve = async () => null;
  const placeId = "campus:101";
  const current = async () =>
    projectDestination(
      { ...point, placeId, name: "School" },
      await loadDestinationFacts(),
      "public",
    )?.placeId;
  try {
    registerPlaceResolver("campus", ownedPlaceResolver("knowledge-ourairports", resolve));
    expect(await current()).toBe(placeId);
    beginPlaceResolverStaging();
    registerPlaceResolver("campus", ownedPlaceResolver("transit-other", resolve));
    expect(await current()).toBe(placeId);
    rollbackPlaceResolverStaging();
    expect(await current()).toBe(placeId);
    beginPlaceResolverStaging();
    registerPlaceResolver("campus", ownedPlaceResolver("transit-other", resolve));
    commitPlaceResolverStaging();
    expect(await current()).toBeNull();
  } finally {
    rollbackPlaceResolverStaging();
    restorePlaceResolvers(snapshot);
  }
});
const receipt = {
  sourceId: "permitted",
  name: "Permitted publisher",
  attributionText: "Full credit",
};

it.each(["private", "public"] as const)(
  "projectsRestrictedSecondaryIdentity for a %s route and keeps the selected point",
  async (audience) => {
    const waypoints = [
      {
        lat: 50,
        lng: 6,
        label: "Provider name",
        place: {
          placeId: "osm:node/9",
          ids: { gtfs: "stop123" },
          routingEntrance: [7, 55] as [number, number],
        },
      },
      { lat: 51, lng: 7, label: "Incoming link" },
      { lat: 52, lng: 8, label: "Provider text", place: { placeId: "blocked:1" } },
    ];
    const route = projectJourney(
      { version: 2, mode: "driving", waypoints },
      await loadDestinationFacts(),
      audience,
    );
    expect(route.waypoints).toEqual([
      { lat: 50, lng: 6, place: { placeId: "osm:node/9" } },
      { lat: 51, lng: 7 },
      { lat: 52, lng: 8 },
    ]);
    expect(waypoints[0]?.label).toBe("Provider name");
  },
);

it.each(["blocked", "gtfs", "disabled", "unknown", "gated"])(
  "drops only fields depending on %s and keeps all evidence for the others",
  async (sourceId) => {
    const forbidden = { sourceId, name: "Cannot publish" };
    const input = {
      ...point,
      name: "Do not keep",
      address: "Main Street",
      fieldContributors: {
        name: [receipt, forbidden],
        address: [receipt],
        lat: [forbidden],
        lng: [],
      },
    };
    const facts = await loadDestinationFacts();
    for (const audience of ["private", "public"] as const) {
      expect(projectDestination(input, facts, audience)).toEqual({
        ...point,
        name: "",
        address: "Main Street",
        fieldContributors: { address: [receipt], lng: [] },
      });
    }
    expect(input.name).toBe("Do not keep");
  },
);

it("keeps an owner's name and address that need no credit beside a credited position", async () => {
  const facts = await loadDestinationFacts();
  const input = {
    ...point,
    name: "Café Einstein",
    address: "Main Street",
    fieldContributors: { name: [], address: [], lat: [receipt], lng: [receipt] },
  };
  expect(projectSavedRow(input, facts)).toEqual(input);
  const { name: _, address: __, ...position } = input.fieldContributors;
  expect(projectSavedRow({ ...input, fieldContributors: position }, facts)).toMatchObject({
    name: "",
    address: null,
  });
});

it("refuses conflicting references without inferring a new primary from a secondary identifier", async () => {
  const facts = await loadDestinationFacts();
  expect(
    projectDestination({ ...point, name: "Branch", ids: { osm: "node/10" } }, facts, "private"),
  ).toBeNull();
  expect(
    projectDestination(
      { ...point, name: "Branch", placeId: "blocked:1", ids: { osm: "node/10" } },
      facts,
      "private",
    ),
  ).toMatchObject({ name: "", placeId: null, lat: 50, lng: 6 });
});
