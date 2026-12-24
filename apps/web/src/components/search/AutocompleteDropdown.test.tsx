import type { AutocompleteResult } from "@openmapx/core";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, nth, render, screen, userEvent } from "@/test";
import { AutocompleteDropdown } from "./AutocompleteDropdown";

const brandPhoto = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useBrandLogoAttribution: () => brandPhoto,
}));

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

function makeResult(overrides: Partial<AutocompleteResult> = {}): AutocompleteResult {
  return {
    id: "r1",
    label: "Result one",
    type: "address",
    ...overrides,
  };
}

describe("AutocompleteDropdown", () => {
  it("renders nothing when there are no suggestions", () => {
    const { container } = render(<AutocompleteDropdown suggestions={[]} onSelect={vi.fn()} />);
    expect(container.firstChild).toBe(null);
  });

  it("shows a transit type when a place has an authoritative transit category", () => {
    render(
      <AutocompleteDropdown
        suggestions={[
          makeResult({
            id: "station",
            label: "Aachen Hauptbahnhof",
            sublabel: "Aachen Hauptbahnhof, Lagerhausstrasse, Aachen, Germany",
            type: "poi",
            rawCategory: "railway/station",
          }),
          makeResult({
            id: "office",
            label: "Airport Center",
            sublabel: "Airport Center, Main Street, Frankfurt, Germany",
            type: "poi",
            rawCategory: "office",
          }),
          makeResult({
            id: "bus-stop",
            label: "Aachen Hauptbahnhof Bus",
            sublabel: "Aachen Hauptbahnhof Bus, Aachen, Germany",
            type: "street",
            rawCategory: "highway/bus_stop",
          }),
          makeResult({
            id: "signal-box",
            label: "Aachen Hbf ESTW-A",
            sublabel: "Aachen Hbf ESTW-A, Aachen, Germany",
            type: "poi",
            rawCategory: "railway/signal_box",
          }),
        ]}
        onSelect={vi.fn()}
      />,
    );

    screen.getByText("search.resultTypeStop · Lagerhausstrasse, Aachen, Germany");
    screen.getByText("Main Street, Frankfurt, Germany");
    screen.getByText("search.resultTypeStop · Aachen, Germany");
    screen.getByText("Aachen, Germany");
  });

  it("tags a category with the word that found it only where its name does not match", () => {
    const category = (label: string, value: string) =>
      makeResult({
        id: label,
        label,
        type: "category",
        searchMatch: { kind: "explicit_alias", value, normalized: value.toLowerCase() },
      });
    render(
      <AutocompleteDropdown
        query="bank"
        suggestions={[category("Banken", "Banks"), category("Geldautomaten", "Bankomat")]}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByText("Bankomat")).toBeInTheDocument();
    expect(screen.queryByText("Banks")).not.toBeInTheDocument();
  });

  it("keeps different localities visible for places with the same name", () => {
    render(
      <AutocompleteDropdown
        suggestions={[
          makeResult({ id: "one", label: "Springfield", sublabel: "Springfield, Illinois, USA" }),
          makeResult({ id: "two", label: "Springfield", sublabel: "Springfield, Missouri, USA" }),
        ]}
        onSelect={vi.fn()}
      />,
    );

    screen.getByText("search.resultTypeAddress · Illinois, USA");
    screen.getByText("search.resultTypeAddress · Missouri, USA");
  });

  it("shows a distance from the known user location without changing the address", () => {
    render(
      <AutocompleteDropdown
        suggestions={[
          makeResult({
            label: "Central Cafe",
            sublabel: "Station Road, Aachen",
            type: "poi",
            coordinates: [6.084, 50.775],
          }),
        ]}
        distanceReference={{ kind: "user_location", coordinates: [6.084, 50.775] }}
        onSelect={vi.fn()}
      />,
    );

    // The address stays whole; the distance sits under the icon, with its
    // reference spelled out for assistive technology.
    screen.getByText("Station Road, Aachen");
    expect(screen.getByRole("option").textContent).toContain("0 m search.fromYou");
    // The name leads; the distance is read after the address, not before the place.
    expect(screen.getByRole("option", { name: /^Central Cafe/ })).toBeInTheDocument();
  });

  it("uses the map center only without a user fix and leaves unknown positions unmeasured", () => {
    render(
      <AutocompleteDropdown
        suggestions={[
          makeResult({ id: "near", label: "Near", coordinates: [6.084, 50.775] }),
          makeResult({ id: "unknown", label: "Unknown" }),
        ]}
        distanceReference={{ kind: "search_area_center", coordinates: [6.084, 50.775] }}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByRole("option", { name: /Near/ }).textContent).toContain(
      "0 m search.fromMapCenter",
    );
    expect(screen.getByRole("option", { name: /Unknown/ }).textContent).not.toContain(
      "fromMapCenter",
    );
  });

  it("shows the place type without an address and preserves unfamiliar address formats", () => {
    render(
      <AutocompleteDropdown
        suggestions={[
          makeResult({ id: "one", label: "Riverside", sublabel: undefined, type: "street" }),
          makeResult({
            id: "two",
            label: "Old Mill",
            sublabel: "Near the old bridge,  upstairs",
            type: "poi",
          }),
        ]}
        onSelect={vi.fn()}
      />,
    );

    screen.getByText("search.resultTypeStreet");
    expect(nth(screen.getAllByRole("option"), 1).querySelector("p")?.textContent).toBe(
      "Near the old bridge,  upstairs",
    );
  });

  it("distinguishes category and brand actions from concrete places", () => {
    render(
      <AutocompleteDropdown
        suggestions={[
          makeResult({
            id: "category",
            label: "Coffee",
            type: "category",
            sublabel: "search.searchCategory",
          }),
          makeResult({ id: "brand", label: "Coffee Co", type: "brand", sublabel: "Coffee shops" }),
          makeResult({
            id: "place",
            label: "Coffee Co",
            type: "poi",
            sublabel: "Main Street, Aachen",
          }),
        ]}
        onSelect={vi.fn()}
      />,
    );

    screen.getByText("search.searchCategory");
    screen.getByText("search.searchBrand · Coffee shops");
    screen.getByText("Main Street, Aachen");
  });

  it("selects the original suggestion object and full address after display shortening", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const suggestion = makeResult({
      label: "Aachen Hauptbahnhof",
      sublabel: "Aachen Hauptbahnhof, Lagerhausstrasse, Aachen, Aachen, Germany",
      type: "poi",
    });
    render(
      <AutocompleteDropdown
        suggestions={[
          makeResult({ id: "first", label: "Berlin", sublabel: "Germany", type: "region" }),
          suggestion,
        ]}
        onSelect={onSelect}
      />,
    );
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(screen.getByText("Berlin")).toBeVisible();
    expect(screen.getByText("search.resultTypeArea · Germany")).toBeInTheDocument();
    expect(screen.getByText("Lagerhausstrasse, Aachen, Germany")).toBeInTheDocument();
    expect(screen.queryByText(/Aachen Hauptbahnhof, Lagerhausstrasse/)).toBeNull();

    await user.click(screen.getByRole("option", { name: /Aachen Hauptbahnhof/ }));

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(suggestion);
    expect(onSelect.mock.calls[0]?.[0]).toBe(suggestion);
    expect(suggestion.sublabel).toBe(
      "Aachen Hauptbahnhof, Lagerhausstrasse, Aachen, Aachen, Germany",
    );
  });

  it("does not render an empty or redundant badge for an ordinary result", () => {
    render(
      <AutocompleteDropdown
        suggestions={[
          makeResult({
            label: "Berlin",
            searchMatch: { kind: "name", value: "Berlin", normalized: "berlin" },
          }),
        ]}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getAllByText("Berlin")).toHaveLength(1);
    expect(screen.getByRole("option").textContent).toBe("Berlinsearch.resultTypeAddress");
  });

  it("returns the unchanged canonical label when a badge row is clicked", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const suggestion = makeResult({
      id: "oa:EDDF",
      label: "Frankfurt am Main Airport",
      type: "poi",
      searchMatch: { kind: "authoritative_code", value: "FRA", normalized: "fra" },
    });
    render(<AutocompleteDropdown suggestions={[suggestion]} onSelect={onSelect} />);

    expect(screen.getByText("FRA")).toBeVisible();
    await user.click(screen.getByRole("option", { name: /Frankfurt am Main Airport.*FRA/i }));

    const selected = onSelect.mock.calls[0]?.[0] as AutocompleteResult;
    expect(selected.label).toBe("Frankfurt am Main Airport");
  });

  it("bolds the part of each label that the typed words start", () => {
    render(
      <AutocompleteDropdown
        suggestions={[
          makeResult({ label: "Café Einstein" }),
          makeResult({ id: "b", label: "Bar" }),
        ]}
        onSelect={vi.fn()}
        query="cafe"
      />,
    );

    const bold = [...document.querySelectorAll("strong")].map((node) => node.textContent);
    expect(bold).toEqual(["Café"]);
    expect(screen.getByRole("option", { name: /Café Einstein/ })).toBeInTheDocument();
  });

  it("exposes a listbox whose options the input can point at", () => {
    render(
      <AutocompleteDropdown
        suggestions={[makeResult({ id: "a" }), makeResult({ id: "b", label: "Two" })]}
        onSelect={vi.fn()}
        highlightedIndex={1}
        idPrefix="search-bar"
      />,
    );

    expect(screen.getByRole("listbox").id).toBe("search-bar-listbox");
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.id)).toEqual([
      "search-bar-option-0",
      "search-bar-option-1",
    ]);
    expect(nth(options, 1).getAttribute("aria-selected")).toBe("true");
    expect(nth(options, 0).getAttribute("aria-selected")).toBe("false");
  });

  it("describes airports as airports, not transit stops", () => {
    render(
      <AutocompleteDropdown
        suggestions={[
          makeResult({
            label: "Coffee Point Airstrip",
            sublabel: "Egegik, US",
            type: "poi",
            rawCategory: "aeroway/aerodrome",
          }),
        ]}
        onSelect={vi.fn()}
      />,
    );

    screen.getByText("search.resultTypeAirport · Egegik, US");
  });

  it("labels recent searches and leaves the area-search row undescribed", () => {
    render(
      <AutocompleteDropdown
        suggestions={[
          makeResult({ id: "recent:x", label: "Berlin cafes", type: "recent_search" }),
          makeResult({ id: "text-search", label: "Search in this area", type: "text_search" }),
        ]}
        onSelect={vi.fn()}
        query="berlin"
      />,
    );

    screen.getByText("search.recentSearch");
    expect(nth(screen.getAllByRole("option"), 1).textContent).toBe("Search in this area");
  });

  it("moves the highlight with the mouse", async () => {
    const user = userEvent.setup();
    const onHighlight = vi.fn();
    render(
      <AutocompleteDropdown
        suggestions={[makeResult({ id: "a" }), makeResult({ id: "b", label: "Two" })]}
        onSelect={vi.fn()}
        onHighlight={onHighlight}
      />,
    );

    await user.hover(screen.getByRole("option", { name: /Two/ }));
    expect(onHighlight).toHaveBeenCalledWith(1);
  });
});

it("keeps exact-file logo credits outside the autocomplete option and icon column", () => {
  brandPhoto.data = {
    logoFile: "Brand.svg",
    url: "https://image.test/brand.svg",
    source: "wikimedia-commons",
    author: "Autocomplete artist",
    pageUrl: "https://commons.wikimedia.org/wiki/File:Brand.svg",
    licensing: licensingFromDeclaration(
      "CC BY 4.0",
      "https://creativecommons.org/licenses/by/4.0/",
    ),
  };
  try {
    const onSelect = vi.fn();
    const { container } = render(
      <AutocompleteDropdown
        suggestions={[
          makeResult({
            type: "brand",
            label: "Brand",
            brand: {
              qid: "Q1",
              name: "Brand",
              kind: ["brand"],
              logoFile: "Brand.svg",
              contributors: [{ sourceId: "catalogue", name: "Captured catalogue" }],
            },
          }),
        ]}
        onSelect={onSelect}
      />,
    );
    const option = screen.getByRole("option");
    expect(option.querySelector("button, a")).toBeNull();
    expect(container.querySelector(".MuiListItemIcon-root")?.textContent).toBe("");
    expect(screen.getByText("Autocomplete artist", { exact: false })).toBeVisible();
    expect(screen.getByText("Captured catalogue")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "photoGallery.credits" }));
    expect(onSelect).not.toHaveBeenCalled();
  } finally {
    brandPhoto.data = undefined;
  }
});
