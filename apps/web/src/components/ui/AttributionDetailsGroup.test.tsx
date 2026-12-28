import {
  buildAttributionPresentation,
  projectAttributionPresentations,
} from "@openmapx/core/attribution";
import { type Attribution, OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import { dataSourceToAttribution } from "@openmapx/mobility-core/contributors";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { memo, StrictMode, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { useVisibleMapCredits } from "@/lib/visibleMapCredits";
import { nth } from "@/test";
import motis from "../../../../../integrations/transit-motis/manifest.json";
import swiss from "../../../../../integrations/transit-opentransportdata-ch/manifest.json";
import en from "../../../../../packages/i18n/locales/en.json";
import { AttributionDetailsGroup } from "./AttributionDetailsGroup";
import { AttributionStrip } from "./AttributionStrip";
import { SectionAttribution } from "./SectionAttribution";

const source: Attribution = {
  sourceId: "agency",
  name: "Agency",
  url: "https://agency.example/",
  attributionText: "Required adjacent notice",
};
const secondary: Attribution = {
  ...source,
  attributionText: "Distinct notice",
  url: "https://agency.example/other",
};
const optional: Attribution = {
  sourceId: "optional",
  name: "Observations",
  licensing: {
    version: 1,
    bindings: [
      { scope: "data", subject: "Data", license: { kind: "spdx", expression: "CC-BY-4.0" } },
    ],
  },
};
const intl = (children: React.ReactNode) => (
  <NextIntlClientProvider locale="en" messages={en}>
    {children}
  </NextIntlClientProvider>
);

describe("grouped content credits", () => {
  it("keeps visible notices with each scrolling row even for repeated sources", () => {
    const plain = { sourceId: "agency", name: "Agency" };
    const content = (second: boolean) =>
      intl(
        <AttributionDetailsGroup>
          <section aria-label="First">
            <AttributionStrip attributions={[plain]} />
          </section>
          {second && <AttributionStrip attributions={[plain]} />}
          <AttributionStrip attributions={[source]} />
          <AttributionStrip attributions={[source]} />
          <AttributionStrip attributions={[secondary]} />
        </AttributionDetailsGroup>,
      );
    const { rerender } = render(content(true));
    expect(screen.getAllByText("Agency")).toHaveLength(2);
    expect(screen.getAllByText("Required adjacent notice")).toHaveLength(2);
    expect(screen.getByText("Distinct notice")).toBeTruthy();
    const first = within(screen.getByRole("region", { name: "First" }));
    expect(first.getByText("Agency")).toBeVisible();
    rerender(content(false));
    expect(first.getByText("Agency")).toBeTruthy();
  });

  it("shares one action while retaining adjacent notices, distinct receipts and image actions", () => {
    render(
      intl(
        <StrictMode>
          <AttributionDetailsGroup>
            <section aria-label="First">
              <AttributionStrip attributions={[source]} />
            </section>
            <section aria-label="Second">
              <AttributionStrip attributions={[source, secondary]} />
            </section>
            <section aria-label="Image">
              <AttributionStrip attributions={[optional]} surface="image" />
            </section>
          </AttributionDetailsGroup>
        </StrictMode>,
      ),
    );
    expect(
      within(screen.getByRole("region", { name: "First" })).getByText("Required adjacent notice"),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("region", { name: "Second" })).getByText("Required adjacent notice"),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("region", { name: "Image" })).getByRole("button", {
        name: "Credits",
      }),
    ).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Credits" })).toHaveLength(2);
    const action = screen.getAllByRole("button", { name: "Credits" }).at(-1);
    if (!action) throw new Error("Shared action missing");
    fireEvent.click(action);
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getAllByRole("listitem")).toHaveLength(2);
    expect(dialog.getByText("Required adjacent notice")).toBeTruthy();
    expect(dialog.getByText("Distinct notice")).toBeTruthy();
    expect(
      dialog.getAllByRole("link", { name: "Agency" }).map((link) => link.getAttribute("href")),
    ).toEqual(["https://agency.example/", "https://agency.example/other"]);
    expect(dialog.queryByText("Observations")).toBeNull();
  });

  it("replaces dynamic receipts and removes unmounted sections instead of accumulating stale credits", () => {
    const content = (first: Attribution[], second: boolean) =>
      intl(
        <AttributionDetailsGroup>
          <AttributionStrip attributions={first} provenanceDisplay="details" />
          {second && <AttributionStrip attributions={[secondary]} />}
        </AttributionDetailsGroup>,
      );
    const { rerender } = render(content([source], true));
    rerender(content([optional], false));
    expect(screen.getAllByRole("button", { name: "Credits" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Credits" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getAllByRole("listitem")).toHaveLength(1);
    expect(dialog.getByText("Observations")).toBeTruthy();
    expect(dialog.queryByText("Agency")).toBeNull();
    expect(dialog.queryByText("Distinct notice")).toBeNull();
    rerender(content([], false));
    expect(screen.queryByRole("button", { name: "Credits" })).toBeNull();
  });

  it("keeps panel notices where their content is rendered without moving image credits", () => {
    render(
      intl(
        <StrictMode>
          <AttributionDetailsGroup placement="footer">
            <section aria-label="Header">
              <AttributionStrip attributions={[source]} />
            </section>
            <section aria-label="Overview">
              <SectionAttribution attributions={[source, secondary, optional]} inset />
            </section>
            <section aria-label="Image">
              <AttributionStrip attributions={[optional]} surface="image" />
            </section>
            <p>End of panel content</p>
          </AttributionDetailsGroup>
        </StrictMode>,
      ),
    );
    expect(
      within(screen.getByRole("region", { name: "Header" })).getByText("Required adjacent notice"),
    ).toBeVisible();
    const overview = within(screen.getByRole("region", { name: "Overview" }));
    expect(overview.getByText("Distinct notice")).toBeVisible();
    expect(overview.queryByText(/Observations/)).toBeNull();
    const footer = screen.getAllByRole("group").at(-1);
    if (!footer) throw new Error("Missing footer");
    expect(footer.textContent).toBe("Credits");
    expect(
      screen.getByText("End of panel content").compareDocumentPosition(footer) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      within(screen.getByRole("region", { name: "Image" })).getByRole("button", {
        name: "Credits",
      }),
    ).toBeTruthy();
    fireEvent.click(within(footer).getByRole("button", { name: "Credits" }));
    expect(within(screen.getByRole("dialog")).getAllByRole("listitem")).toHaveLength(3);
  });

  it("updates the consolidated footer when mounted panel content changes", () => {
    const content = (receipts: Attribution[], extra: boolean) =>
      intl(
        <AttributionDetailsGroup placement="footer">
          <AttributionStrip attributions={receipts} />
          {extra && <AttributionStrip attributions={[secondary]} />}
        </AttributionDetailsGroup>,
      );
    const { rerender } = render(content([source], true));
    rerender(content([optional], false));
    expect(screen.queryByText("Required adjacent notice")).toBeNull();
    expect(screen.queryByText("Distinct notice")).toBeNull();
    expect(screen.getAllByRole("group")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Credits" }));
    expect(within(screen.getByRole("dialog")).getByText("Observations")).toBeTruthy();
    rerender(content([], false));
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("preserves adjacent notices in distinct sections and separates their acquisition times", () => {
    render(
      intl(
        <AttributionDetailsGroup placement="footer">
          <AttributionStrip attributions={[{ ...source, retrievedAt: "2026-10-16T10:00:00Z" }]} />
          <AttributionStrip attributions={[{ ...source, retrievedAt: "2026-10-16T11:00:00Z" }]} />
        </AttributionDetailsGroup>,
      ),
    );
    expect(screen.getAllByText("Required adjacent notice")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Credits" }));
    expect(within(screen.getByRole("dialog")).getAllByRole("listitem")).toHaveLength(2);
  });

  it("keeps widget-required notices adjacent and shares their details without repeating the notice below", () => {
    render(
      intl(
        <AttributionDetailsGroup placement="footer" shareNotices="place">
          <section aria-label="Weather">
            <AttributionStrip
              attributions={[source, { sourceId: "station", name: "Weather station" }]}
              keepVisibleWithContent
            />
          </section>
          <section aria-label="Ordinary section">
            <AttributionStrip attributions={[optional]} />
          </section>
        </AttributionDetailsGroup>,
      ),
    );
    expect(
      within(screen.getByRole("region", { name: "Weather" })).getByText("Required adjacent notice"),
    ).toBeTruthy();
    expect(screen.getAllByText("Required adjacent notice")).toHaveLength(1);
    expect(
      within(screen.getByRole("region", { name: "Weather" })).getByText("Weather station"),
    ).toBeVisible();
    const footer = screen.getAllByRole("group").at(-1);
    if (!footer) throw new Error("Panel footer missing");
    expect(within(footer).queryByText("Required adjacent notice")).toBeNull();
    fireEvent.click(within(footer).getByRole("button", { name: "Credits" }));
    expect(within(screen.getByRole("dialog")).getByText("Required adjacent notice")).toBeTruthy();
  });

  it("keeps the footer action and required branding when every notice must remain adjacent", () => {
    const branded: Attribution = {
      sourceId: "weather",
      name: "OpenWeather",
      attributionText: "Required adjacent notice",
      licensing: {
        version: 1,
        bindings: [
          {
            scope: "service",
            subject: "API",
            license: { kind: "unknown" },
            attribution: {
              placement: "visible",
              surfaces: ["content"],
              basis: "provider-terms",
              reviewedAt: "2026-10-16",
              evidenceUrls: ["https://openweathermap.org/"],
              reason: "Required branding beside readings",
              compactText: "Required adjacent notice",
              logo: "openweather",
            },
          },
        ],
      },
    };
    render(
      intl(
        <AttributionDetailsGroup placement="footer">
          <AttributionStrip attributions={[branded]} keepVisibleWithContent />
        </AttributionDetailsGroup>,
      ),
    );
    expect(screen.getAllByText("Required adjacent notice")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Credits" }));
    expect(within(screen.getByRole("dialog")).getByText("Required adjacent notice")).toBeTruthy();
    expect(
      within(screen.getByRole("dialog")).getByRole("img", { name: "OpenWeather" }),
    ).toBeTruthy();
  });
});

it("collects supplemental details and leaves only necessary text in place", () => {
  render(
    intl(
      <AttributionDetailsGroup placement="footer" label="Data sources">
        <section aria-label="Result">
          <AttributionStrip
            attributions={[source, optional]}
            additionalDetails={[{ html: "Independent notice" }]}
          />
        </section>
        <AttributionStrip attributions={[]} additionalDetails={[{ html: "Only a supplement" }]} />
      </AttributionDetailsGroup>,
    ),
  );
  expect(
    within(screen.getByRole("region", { name: "Result" })).getByText("Required adjacent notice"),
  ).toBeVisible();
  expect(screen.queryByText("Data sources")).toBeNull();
  expect(screen.queryByText(/Observations/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Credits" }));
  expect(screen.getByText("Independent notice")).toBeVisible();
  expect(screen.getByText("Only a supplement")).toBeVisible();
});

it("shares the visible OSM notice and keeps distinct place suppliers and changing results", () => {
  const osm = OPENSTREETMAP_ATTRIBUTION;
  const mirror = {
    ...osm,
    sourceId: "overpass",
    name: "Overpass",
    url: "https://overpass-api.de/",
  };
  const content = (show: boolean) =>
    intl(
      <AttributionDetailsGroup>
        {show && (
          <section aria-label="First">
            <AttributionStrip placeList attributions={[osm, source]} />
          </section>
        )}
        <section aria-label="Second">
          <AttributionStrip placeList attributions={[mirror, source]} />
        </section>
      </AttributionDetailsGroup>,
    );
  const view = render(content(true));
  expect(screen.getAllByRole("link", { name: "OpenStreetMap contributors" })).toHaveLength(1);
  expect(screen.getAllByText("Required adjacent notice")).toHaveLength(2);
  expect(
    screen.getByRole("link", { name: "OpenStreetMap contributors" }).closest("section"),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Credits" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getAllByRole("listitem")).toHaveLength(3);
  view.rerender(content(false));
  expect(dialog.getAllByRole("listitem")).toHaveLength(2);
  expect(dialog.getByRole("link", { name: "Overpass" })).toHaveAttribute(
    "href",
    "https://overpass-api.de/",
  );
});

it("leaves explicit per-item, branded, modified and pinned place credits in their own rows", () => {
  const branded: Attribution = {
    sourceId: "mapillary",
    name: "Mapillary",
    licensing: {
      version: 1,
      bindings: [
        {
          scope: "service",
          subject: "API",
          license: { kind: "unknown" },
          attribution: {
            placement: "visible",
            surfaces: ["content"],
            basis: "provider-terms",
            reviewedAt: "2026-10-14",
            evidenceUrls: ["https://www.mapillary.com/terms"],
            reason: "Linked visible logo",
            logo: "mapillary",
            compactText: "Mapillary",
          },
        },
      ],
    },
  };
  const row = (id: string) => (
    <section key={id} aria-label={id}>
      <AttributionStrip placeList attributions={[branded]} />
      <AttributionStrip
        placeList
        keepVisibleWithContent
        attributions={[OPENSTREETMAP_ATTRIBUTION]}
      />
      <AttributionStrip
        placeList
        attributions={[{ ...OPENSTREETMAP_ATTRIBUTION, modified: true }]}
      />
      <AttributionStrip
        placeList
        attributions={[
          {
            sourceId: "file",
            name: "Files",
            licensing: {
              version: 1,
              bindings: [
                {
                  scope: "data",
                  subject: "work",
                  license: { kind: "per-item" },
                  notice: "Individual credit",
                },
              ],
            },
          },
        ]}
      />
    </section>
  );
  render(
    intl(
      <AttributionDetailsGroup>
        {row("First")}
        {row("Second")}
      </AttributionDetailsGroup>,
    ),
  );
  for (const name of ["First", "Second"]) {
    const region = within(screen.getByRole("region", { name }));
    expect(region.getAllByRole("link", { name: "OpenStreetMap contributors" })).toHaveLength(2);
    expect(region.getByText(/Individual credit/)).toBeVisible();
    expect(region.getByRole("img", { name: "Mapillary" })).toBeVisible();
  }
});

it("borrows a visible map credit only while its wording, links and details cover the results", async () => {
  const osm = OPENSTREETMAP_ATTRIBUTION;
  const map = projectAttributionPresentations([buildAttributionPresentation(osm, "map")]);
  const content = (receipt: Attribution, active = true) =>
    intl(
      <AttributionDetailsGroup active={active}>
        <AttributionStrip placeList attributions={[receipt]} />
      </AttributionDetailsGroup>,
    );
  const view = render(content(osm));
  const link = () => screen.queryByRole("link", { name: "OpenStreetMap contributors" });
  const button = () => screen.queryByRole("button", { name: "Credits" });
  expect(link()).toBeVisible();
  expect(button()).toBeVisible();
  try {
    act(() => useVisibleMapCredits.setState({ credits: map }));
    expect(link()).toBeNull();
    expect(button()).toBeNull();

    // A full-screen view can obscure the map without unmounting it.
    view.rerender(content(osm, false));
    expect(link()).toBeVisible();
    expect(button()).toBeVisible();

    view.rerender(content({ ...osm, retrievedAt: "2026-10-01T00:00:00Z" }));
    expect(link()).toBeNull();
    expect(button()).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Credits" }));
    view.rerender(content(osm));
    expect(screen.getByRole("dialog")).toBeVisible();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(button()).toBeNull();

    act(() =>
      useVisibleMapCredits.setState({
        credits: {
          ...map,
          visible: map.visible.map((entry) => ({
            ...entry,
            html: entry.html.replace("www.openstreetmap.org", "other.example"),
          })),
        },
      }),
    );
    expect(link()).toHaveAttribute("href", osm.url);
    expect(button()).toBeVisible();
  } finally {
    act(() => useVisibleMapCredits.setState({ credits: null }));
  }
  expect(link()).toBeVisible();
  expect(button()).toBeVisible();
});

it("updates the grouped footer on a single-row change without re-rendering sibling strips and clears cleanly", () => {
  const siblingRenders = { count: 0 };
  let updateRow0: ((next: Attribution[]) => void) | null = null;
  let clearRows: (() => void) | null = null;

  const DynamicRow = memo(function DynamicRow() {
    const [receipts, setReceipts] = useState<Attribution[]>([source]);
    updateRow0 = setReceipts;
    return <AttributionStrip attributions={receipts} />;
  });

  const SiblingRow = memo(function SiblingRow() {
    siblingRenders.count += 1;
    return <AttributionStrip attributions={[source]} />;
  });

  function Harness() {
    const [show, setShow] = useState(true);
    clearRows = () => setShow(false);
    return (
      <AttributionDetailsGroup placement="footer">
        {show && (
          <>
            <DynamicRow />
            <SiblingRow />
            <SiblingRow />
          </>
        )}
      </AttributionDetailsGroup>
    );
  }

  render(intl(<Harness />));
  // Each sibling renders once on mount; group registration does not trigger a second pass.
  expect(siblingRenders.count).toBe(2);
  expect(screen.getAllByRole("button", { name: "Credits" })).toHaveLength(1);

  siblingRenders.count = 0;
  act(() => {
    updateRow0?.([secondary]);
  });
  expect(siblingRenders.count).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "Credits" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("Required adjacent notice")).toBeTruthy();
  expect(dialog.getByText("Distinct notice")).toBeTruthy();

  act(() => {
    clearRows?.();
  });
  expect(screen.queryByRole("button", { name: "Credits" })).toBeNull();
});

it("keeps per-strip disclosure controls during SSR where layout effects do not run", () => {
  const markup = renderToStaticMarkup(
    intl(
      <AttributionDetailsGroup placement="footer">
        <AttributionStrip attributions={[optional]} />
      </AttributionDetailsGroup>,
    ),
  );
  expect(markup).toContain("Credits");
});

it("shares the direct Swiss link across journey segments but retains distinct retrievals", () => {
  const data = dataSourceToAttribution(nth(swiss.dataSources, 0));
  render(
    intl(
      <AttributionDetailsGroup placement="footer" shareNotices="journey">
        {["10", "11"].map((hour) => (
          <section key={hour}>
            <AttributionStrip
              attributions={[{ ...data, retrievedAt: `2026-10-16T${hour}:00:00Z` }]}
            />
          </section>
        ))}
      </AttributionDetailsGroup>,
    ),
  );
  const link = screen.getByRole("link", { name: "opentransportdata.swiss" });
  expect(link).toHaveAttribute("href", "https://opentransportdata.swiss/");
  expect(link.closest("section")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Credits" }));
  expect(within(screen.getByRole("dialog")).getAllByRole("listitem")).toHaveLength(2);
});
it("keeps a changed journey notice, operator conditions and explicit adjacency in their own sections", () => {
  const transit = dataSourceToAttribution(nth(motis.dataSources, 0));
  const local = { ...transit, attributionText: "Operator notice for this service" };
  const bindings =
    transit.licensing?.bindings.map((b) => ({ ...b, notice: "Operator credit" })) ?? [];
  const restricted = { ...transit, licensing: { version: 1 as const, bindings } };
  render(
    intl(
      <AttributionDetailsGroup placement="footer" shareNotices="journey">
        <section aria-label="Custom">
          <AttributionStrip attributions={[local]} />
        </section>
        <section aria-label="Operator">
          <AttributionStrip attributions={[restricted]} />
        </section>
        <section aria-label="Adjacent">
          <AttributionStrip keepVisibleWithContent attributions={[transit]} />
        </section>
      </AttributionDetailsGroup>,
    ),
  );
  for (const name of ["Custom", "Operator", "Adjacent"])
    expect(
      screen.getByRole("region", { name }).querySelector("[data-attribution-row]"),
    ).toBeVisible();
});
