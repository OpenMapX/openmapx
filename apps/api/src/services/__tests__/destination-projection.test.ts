import { expect, it, vi } from "vitest";
import {
  loadDestinationFacts,
  projectDestination,
  projectJourney,
} from "../destination-projection";

vi.mock("../../integration-host", () => ({
  getAllIntegrations: () => [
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
