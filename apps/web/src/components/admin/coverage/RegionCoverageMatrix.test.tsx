import type { CoverageRegionsResponse } from "@openmapx/core/coverage";
import { describe, expect, it, vi } from "vitest";
import { nth, render, screen, userEvent, within } from "@/test";
import { RegionCoverageMatrix } from "./RegionCoverageMatrix";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const data: CoverageRegionsResponse = {
  schemaVersion: 1,
  snapshotId: "snapshot-1",
  generatedAt: "2026-09-10T12:00:00.000Z",
  evaluatedAt: "2026-09-10T12:00:00.000Z",
  collectionStatus: "complete",
  collectionAgeSeconds: 0,
  warnings: [],
  authorities: [],
  regions: [
    {
      region: { key: "extract:first", label: "First extract", kind: "extract" },
      domains: {
        addresses: {
          domain: "addresses",
          status: "unknown",
          operational: 0,
          limited: 0,
          unavailable: 0,
          unknown: 2,
          attention: 2,
          reasons: [],
        },
        pois: {
          domain: "pois",
          status: "operational",
          operational: 1,
          limited: 0,
          unavailable: 0,
          unknown: 0,
          attention: 0,
          reasons: [],
        },
        transit: {
          domain: "transit",
          status: "limited",
          operational: 0,
          limited: 1,
          unavailable: 0,
          unknown: 0,
          attention: 1,
          reasons: [],
        },
        ev: {
          domain: "ev",
          status: "unavailable",
          operational: 0,
          limited: 0,
          unavailable: 1,
          unknown: 0,
          attention: 1,
          reasons: [],
        },
        parking: {
          domain: "parking",
          status: "unknown",
          operational: 0,
          limited: 0,
          unavailable: 0,
          unknown: 1,
          attention: 1,
          reasons: [],
        },
        fuel: {
          domain: "fuel",
          status: "limited",
          operational: 0,
          limited: 1,
          unavailable: 0,
          unknown: 0,
          attention: 1,
          reasons: ["source_partial"],
        },
        cameras: {
          domain: "cameras",
          status: "operational",
          operational: 1,
          limited: 0,
          unavailable: 0,
          unknown: 0,
          attention: 0,
          reasons: [],
        },
        traffic: {
          domain: "traffic",
          status: "operational",
          operational: 1,
          limited: 0,
          unavailable: 0,
          unknown: 0,
          attention: 0,
          reasons: [],
        },
      },
      sourceCount: 4,
      attentionCount: 3,
    },
  ],
  total: 1,
  unassignedSourceCount: 0,
  pagination: { offset: 0, limit: 50, total: 1, hasMore: false, snapshotId: "snapshot-1" },
};

describe("RegionCoverageMatrix", () => {
  it("routes region and domain selections through accessible buttons", async () => {
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(
      <RegionCoverageMatrix data={data} selectedRegionId="extract:first" onSelect={onSelect} />,
    );

    await user.click(
      nth(screen.getAllByRole("button", { name: "First extract extract:first" }), 0),
    );
    expect(onSelect).toHaveBeenCalledWith("extract:first");

    await user.click(
      nth(screen.getAllByRole("button", { name: /^Addresses · First extract Unknown/ }), 0),
    );
    expect(onSelect).toHaveBeenCalledWith("extract:first", "addresses");
    expect(screen.getByRole("columnheader", { name: "Cameras" })).toBeTruthy();
    const cameras = screen.getAllByRole("button", { name: /^Cameras · First extract Operational/ });
    await user.click(nth(cameras, -1));
    expect(onSelect).toHaveBeenCalledWith("extract:first", "cameras");
  });

  it("keeps unknown domains and the selected region when narrowing to gaps", async () => {
    render(
      <RegionCoverageMatrix data={data} selectedRegionId="extract:first" onSelect={vi.fn()} />,
    );
    // Both layouts are mounted. jsdom does not switch CSS media queries.
    const region = screen.getByRole("article", { hidden: true });
    const mobile = within(region);
    expect(mobile.getByText("Cameras")).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText("Only gaps and unknowns"));
    expect(mobile.queryByText("Cameras")).toBeNull();
    expect(mobile.getByText("Addresses").closest("button")).toHaveTextContent("0 / 2");
    expect(mobile.getByText("First extract").closest("button")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("names the group of sources without a region in the reader's words", () => {
    const row = nth(data.regions, 0);
    const region = { key: "unassigned", label: "server text", kind: "unassigned" as const };
    render(
      <RegionCoverageMatrix
        data={{ ...data, regions: [{ ...row, region }] }}
        onSelect={() => {}}
      />,
    );
    expect(screen.queryByText("server text")).toBeNull();
    expect(screen.getAllByText("Region not specified").length).toBeGreaterThan(0);
  });

  it("words and groups the counts on the narrow layout and the unassigned note", () => {
    const row = nth(data.regions, 0);
    render(
      <RegionCoverageMatrix
        data={{
          ...data,
          regions: [{ ...row, sourceCount: 1234, attentionCount: 1001 }],
          unassignedSourceCount: 1,
        }}
        onSelect={() => {}}
      />,
    );

    expect(screen.getByText("Sources: 1,234")).toBeTruthy();
    expect(screen.getByText("Attention: 1,001")).toBeTruthy();
    expect(screen.getByText("1 source has no verified region association.")).toBeTruthy();
  });
});
