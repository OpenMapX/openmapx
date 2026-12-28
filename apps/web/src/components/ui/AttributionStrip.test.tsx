import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
// @vitest-environment jsdom

import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { IntegrationRegistry } from "@openmapx/integration-framework";
import { IntegrationRegistryContext } from "@openmapx/integration-framework/react";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AttributionStrip } from "./AttributionStrip";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, values?: Record<string, unknown>) => {
    if (key === "showMore") return `+${String(values?.count ?? 0)} more`;
    if (key === "showLess") return "Show less";
    return key;
  },
}));

it("aligns a standalone disclosure at the trailing edge", () => {
  render(
    <AttributionStrip
      attributions={[
        { sourceId: "a", name: "Alpha", licensing: licensingFromDeclaration("CC0-1.0") },
      ]}
    />,
  );
  const button = screen.getByRole("button", { name: "attributions" });
  expect(getComputedStyle(button).marginInlineStart).toBe("auto");
});

const delfi: Attribution = {
  sourceId: "delfi-de",
  name: "DELFI",
  url: "https://www.delfi.de/",
  licensing: {
    version: 1,
    bindings: [
      { scope: "data", subject: "Data", license: { kind: "spdx", expression: "CC-BY-4.0" } },
    ],
  } as const,
};
const tfl: Attribution = {
  sourceId: "tfl",
  name: "Transport for London",
  licensing: {
    version: 1,
    bindings: [
      { scope: "data", subject: "Data", license: { kind: "spdx", expression: "OGL-UK-3.0" } },
    ],
  } as const,
};

describe("AttributionStrip", () => {
  it("returns null when there are no attributions", () => {
    const markup = renderToStaticMarkup(
      <AttributionStrip provenanceDisplay="chips" attributions={[]} />,
    );
    expect(markup).toBe("");
  });

  it("returns null for nullish inputs", () => {
    expect(
      renderToStaticMarkup(<AttributionStrip provenanceDisplay="chips" attributions={null} />),
    ).toBe("");
    expect(
      renderToStaticMarkup(<AttributionStrip provenanceDisplay="chips" attributions={undefined} />),
    ).toBe("");
  });

  it("renders one chip per attribution with name and SPDX license", () => {
    const markup = renderToStaticMarkup(
      <AttributionStrip provenanceDisplay="chips" attributions={[delfi]} />,
    );
    expect(markup).toContain("DELFI");
    expect(markup).toContain("CC-BY-4.0");
    // Linkified by default because attribution.url is set
    expect(markup).toContain('href="https://www.delfi.de/"');
  });

  it("deduplicates attributions by sourceId", () => {
    const markup = renderToStaticMarkup(
      <AttributionStrip provenanceDisplay="chips" attributions={[delfi, delfi, tfl]} />,
    );
    // Each unique sourceId appears once in the data-source-id attribute.
    expect(markup.match(/data-source-id="delfi-de"/g)?.length).toBe(1);
    expect(markup.match(/data-source-id="tfl"/g)?.length).toBe(1);
  });

  it("collapses chips that render identically (same name + license)", () => {
    // Two distinct registry feeds both crediting the same agency.
    const dbRegio: Attribution = { sourceId: "dyn:de/db-regio", name: "Deutsche Bahn AG" };
    const dbSmart: Attribution = { sourceId: "dyn:de/db-smartrbl", name: "Deutsche Bahn AG" };
    const markup = renderToStaticMarkup(
      <AttributionStrip provenanceDisplay="chips" attributions={[dbRegio, dbSmart]} />,
    );
    expect(markup.match(/data-source-id=/g)?.length).toBe(1);
    expect(markup).toContain('data-source-id="dyn:de/db-regio"');
    expect(markup).not.toContain('data-source-id="dyn:de/db-smartrbl"');
  });

  it("preserves distinct required notices and links even when source and label match", () => {
    const credits: Attribution[] = [
      { sourceId: "agency", name: "Agency", attributionText: "Required notice A" },
      { sourceId: "agency", name: "Agency", attributionText: "Required notice B" },
      { sourceId: "other-feed", name: "Agency", url: "https://other.example" },
    ];
    const markup = renderToStaticMarkup(
      <AttributionStrip provenanceDisplay="chips" attributions={credits} />,
    );
    expect(markup.match(/data-source-id=/g)?.length).toBe(3);
    expect(markup).toContain('href="https://other.example"');
  });

  it.each([undefined, "javascript:alert(1)"])(
    "keeps a source with URL %s in local details without creating a chip link",
    (url) => {
      const { container } = render(
        <AttributionStrip provenanceDisplay="chips" attributions={[{ ...tfl, url }]} />,
      );
      expect(container.querySelector("a")).toBeNull();
      fireEvent.click(screen.getByRole("button"));
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveTextContent("Transport for London");
      expect(dialog.querySelector('a[href^="javascript:"]')).toBeNull();
    },
  );

  it("renders plain source credits as linked text with an accessible localized label", () => {
    const markup = renderToStaticMarkup(
      <AttributionStrip
        provenanceDisplay="chips"
        attributions={[delfi, delfi, tfl]}
        variant="plain"
        label="Datenquellen"
      />,
    );
    expect(markup).toContain('aria-label="Datenquellen"');
    expect(markup.match(/data-source-id="delfi-de"/g)?.length).toBe(1);
    expect(markup).toContain('href="https://www.delfi.de/"');
    expect(markup).not.toContain("/licenses#source-");
    expect(markup).toContain("CC-BY-4.0");
    expect(markup).not.toContain("Datenquellen<");
  });

  it("renders chips without anchors when navigable=false", () => {
    const markup = renderToStaticMarkup(
      <AttributionStrip provenanceDisplay="chips" attributions={[delfi]} navigable={false} />,
    );
    expect(markup).not.toContain("<a ");
    expect(markup).toContain("DELFI");
  });

  it("renders HTML attribution text as sanitized links in the tooltip", async () => {
    const routing: Attribution = {
      sourceId: "valhalla-stadia",
      name: "Valhalla (Stadia Maps)",
      url: "https://stadiamaps.com/",
      attributionText:
        'Routing © <a href="https://stadiamaps.com/">Stadia Maps</a>, © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
    };
    const { container } = render(
      <AttributionStrip provenanceDisplay="chips" attributions={[routing]} />,
    );

    fireEvent.mouseOver(container.querySelector("[data-idx]") as HTMLElement);

    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("Routing © Stadia Maps, © OpenStreetMap contributors");
    expect(tooltip.querySelectorAll("a").length).toBe(2);
    expect(tooltip.querySelector('a[href="https://stadiamaps.com/"]')).not.toBeNull();
    expect(
      tooltip.querySelector('a[href="https://www.openstreetmap.org/copyright"]'),
    ).not.toBeNull();
    expect(tooltip.textContent).not.toContain("<a href=");
  });

  it("moves a long license description from the chip into the tooltip", async () => {
    const transitous: Attribution = {
      sourceId: "transitous",
      name: "Transitous",
      licensing: licensingFromDeclaration(
        "Mixed (per upstream GTFS/GBFS feed; mostly open data)",
        undefined,
        "Transitous",
      ),
      attributionText: "Public transport data via Transitous",
    };
    const { container } = render(
      <AttributionStrip
        provenanceDisplay="chips"
        attributions={[transitous]}
        variant="panel-header"
        label="Data sources"
      />,
    );
    expect(container.querySelector("[data-source-id]")?.textContent).toContain(
      "Public transport data via Transitous",
    );

    fireEvent.mouseOver(container.querySelector("[data-idx]") as HTMLElement);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("Public transport data via Transitous");
    expect(tooltip.textContent).toContain("Mixed (per upstream GTFS/GBFS feed; mostly open data)");
  });

  it("keeps a short license label on the chip", () => {
    const markup = renderToStaticMarkup(
      <AttributionStrip
        provenanceDisplay="chips"
        attributions={[
          {
            sourceId: "entur",
            name: "Entur",
            licensing: licensingFromDeclaration("NLOD 2.0", undefined, "Entur"),
          },
        ]}
      />,
    );
    expect(markup).toContain("Entur, NLOD-2.0");
  });

  it("collapses to maxVisible with a toggle that expands and collapses", () => {
    const items: Attribution[] = [
      { sourceId: "a", name: "Alpha", licensing: licensingFromDeclaration("CC0-1.0") },
      { sourceId: "b", name: "Bravo", licensing: licensingFromDeclaration("CC0-1.0") },
      { sourceId: "c", name: "Charlie", licensing: licensingFromDeclaration("CC0-1.0") },
      { sourceId: "d", name: "Delta", licensing: licensingFromDeclaration("CC0-1.0") },
    ];
    const { container } = render(
      <AttributionStrip provenanceDisplay="chips" attributions={items} maxVisible={2} />,
    );
    expect(container.querySelectorAll("[data-source-id]").length).toBe(2);
    const toggle = container.querySelector("button");
    expect(toggle?.textContent).toBe("+2 more");

    fireEvent.click(toggle as HTMLButtonElement);
    expect(container.querySelectorAll("[data-source-id]").length).toBe(4);
    expect(container.querySelector("button")?.textContent).toBe("Show less");

    fireEvent.click(container.querySelector("button") as HTMLButtonElement);
    expect(container.querySelectorAll("[data-source-id]").length).toBe(2);
  });

  it("renders no toggle when item count is within maxVisible", () => {
    const { container } = render(
      <AttributionStrip provenanceDisplay="chips" attributions={[delfi, tfl]} maxVisible={3} />,
    );
    expect(screen.getByRole("button", { name: "attributions" })).not.toBeNull();
    expect(screen.queryByRole("button", { name: /more/ })).toBeNull();
    expect(container.querySelectorAll("[data-source-id]").length).toBe(2);
  });
});

it("never puts required notices behind maxVisible or a hover-only tooltip", () => {
  const items = [
    { sourceId: "eligible", name: "Eligible", licensing: licensingFromDeclaration("CC-BY-4.0") },
    { sourceId: "a", name: "A", attributionText: "Exact required notice A" },
    { sourceId: "b", name: "B", attributionText: "Exact required notice B" },
  ];
  const { container } = render(
    <AttributionStrip provenanceDisplay="chips" attributions={items} maxVisible={1} />,
  );
  expect(container.textContent).toContain("Exact required notice A");
  expect(container.textContent).toContain("Exact required notice B");
  expect(container.querySelectorAll("[data-source-id]")).toHaveLength(3);
});

it("makes every full licence, notice and software subject reachable in one touch action", () => {
  const { container } = render(
    <AttributionStrip provenanceDisplay="chips" attributions={[delfi]} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "attributions" }));
  expect(screen.getByRole("dialog").textContent).toContain("CC-BY-4.0");
  expect(
    screen.getByRole("dialog").querySelector('a[href="https://www.delfi.de/"]'),
  ).not.toBeNull();
  expect(container.querySelector("[data-source-id]")).not.toBeNull();
});

it("opens details without triggering an enclosing image/map action", () => {
  const parent = vi.fn();
  render(
    // biome-ignore lint/a11y/noStaticElementInteractions: Simulates an enclosing image click listener, not a product control.
    <div role="presentation" onClick={parent}>
      <AttributionStrip
        provenanceDisplay="chips"
        attributions={[
          { sourceId: "cc", name: "Author", licensing: licensingFromDeclaration("CC-BY-4.0") },
        ]}
        maxVisible={0}
      />
    </div>,
  );
  fireEvent.click(screen.getByRole("button", { name: "attributions" }));
  expect(parent).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});

it("keeps gallery navigation shortcuts from reaching the window while attribution details has focus", async () => {
  const shortcuts = vi.fn();
  window.addEventListener("keydown", shortcuts);
  try {
    render(<AttributionStrip provenanceDisplay="chips" attributions={[delfi]} />);
    fireEvent.click(screen.getByRole("button", { name: "attributions" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowRight" });
    expect(shortcuts).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  } finally {
    window.removeEventListener("keydown", shortcuts);
  }
});

it("moves focus before hiding the background and restores it after the dialog exits", async () => {
  render(<AttributionStrip provenanceDisplay="chips" attributions={[delfi]} />);
  const trigger = screen.getByRole("button", { name: "attributions" });
  trigger.focus();
  const hiddenFocusedElements: string[] = [];
  const setAttribute = Element.prototype.setAttribute;
  const spy = vi.spyOn(Element.prototype, "setAttribute").mockImplementation(function (
    this: Element,
    ...args: unknown[]
  ) {
    const [name, value] = args;
    if (
      name === "aria-hidden" &&
      value === "true" &&
      document.activeElement !== document.body &&
      this.contains(document.activeElement)
    ) {
      hiddenFocusedElements.push(this.tagName);
    }
    Reflect.apply(setAttribute, this, args);
  });
  try {
    fireEvent.click(trigger);
    expect(hiddenFocusedElements).toEqual([]);
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
  } finally {
    spy.mockRestore();
  }
});

it("retains mandatory branding in the details dialog even if the dialog covers the image or map footer", () => {
  render(
    <AttributionStrip
      provenanceDisplay="chips"
      attributions={[
        {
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
                  surfaces: ["image"],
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
        },
      ]}
      surface="image"
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "attributions" }));
  expect(screen.getByRole("dialog").querySelector('img[alt="Mapillary"]')).not.toBeNull();
  expect(
    screen.getByRole("dialog").querySelector('a[href="https://www.mapillary.com/"]'),
  ).not.toBeNull();
});

it("keeps optional provenance in details while required image notices stay adjacent and wrap", () => {
  const notice =
    "The complete supplied image notice must remain readable even in a narrow navigation panel";
  const required: Attribution = {
    sourceId: "image-service",
    name: "Image service",
    publisher: { name: "Captured photographer", url: "https://image.test/author" },
    url: "https://image.test/page",
    licensing: {
      version: 1,
      bindings: [
        {
          scope: "imagery",
          subject: "Captured photo",
          license: { kind: "spdx", expression: "CC-BY-SA-4.0" },
          notice,
          conditions: ["Keep the supplied embedded notice"],
          attribution: {
            placement: "visible",
            surfaces: ["image"],
            basis: "provider-terms",
            reviewedAt: "2026-10-14",
            evidenceUrls: ["https://image.test/terms"],
            reason: "Required image notice and logo",
            logo: "mapillary",
          },
        },
      ],
    },
  };
  const { container } = render(
    <AttributionStrip
      provenanceDisplay="details"
      attributions={[delfi, required]}
      variant="plain"
      surface="image"
      maxVisible={0}
    />,
  );
  expect(container.textContent).toContain(notice);
  expect(container.querySelector('[data-source-id="delfi-de"]')).toBeNull();
  expect(screen.queryByText(/more/)).toBeNull();
  expect(screen.getAllByRole("button")).toHaveLength(1);
  expect(container.querySelector('img[alt="Mapillary"]')).not.toBeNull();
  const visible = container.querySelector("[data-attribution-notice]");
  expect(visible).toHaveStyle({ whiteSpace: "normal", overflowWrap: "anywhere" });
  expect(visible).not.toHaveStyle({ textOverflow: "ellipsis" });
  fireEvent.click(screen.getByRole("button", { name: "attributions" }));
  const dialog = screen.getByRole("dialog");
  expect(dialog.textContent).toContain("DELFI");
  expect(dialog.textContent).toContain("Captured photographer");
  expect(dialog.textContent).toContain("CC-BY-SA-4.0");
  expect(dialog.textContent).toContain(notice);
  expect(dialog.textContent).toContain("Keep the supplied embedded notice");
  expect(dialog.querySelector('a[href="https://image.test/page"]')).not.toBeNull();
  expect(dialog.querySelector('img[alt="Mapillary"]')).not.toBeNull();
});

it("renders a shared mandatory notice once while retaining every captured grant in details", () => {
  const first: Attribution = {
    sourceId: "one",
    name: "Agency",
    attributionText: "Shared credit",
    licensing: licensingFromDeclaration("ODbL-1.0"),
  };
  const second: Attribution = {
    ...first,
    sourceId: "two",
    licensing: {
      version: 1,
      bindings: [
        ...(first.licensing?.bindings ?? []),
        { scope: "software", subject: "Engine", license: { kind: "spdx", expression: "MIT" } },
      ],
    },
  };
  const { container } = render(
    <AttributionStrip provenanceDisplay="chips" attributions={[first, second]} variant="plain" />,
  );
  expect(container.textContent?.match(/Shared credit/g)).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "attributions" }));
  const dialog = screen.getByRole("dialog");
  expect(dialog.textContent).toContain("ODbL-1.0");
  expect(dialog.textContent).toContain("MIT");
  expect(dialog.textContent).toContain("Engine");
});

it("links a notice whose source has no logo and shows no logo row in its details", () => {
  const supplier: IntegrationMetadata = {
    id: "rates",
    name: "Rates",
    domains: ["map-overlay"],
    isBuiltIn: true,
    enabled: true,
    files: { digest: "d".repeat(64), messageLocales: [] },
    dataSources: [
      {
        sourceId: "rates",
        name: "Rate supplier",
        url: "https://rates.example/",
        providerCountry: "DE",
        providerPrivacyUrl: "https://rates.example/privacy",
        licensing: { version: 1, bindings: [] },
      },
    ],
  };
  render(
    <IntegrationRegistryContext.Provider value={new IntegrationRegistry([supplier])}>
      <AttributionStrip
        provenanceDisplay="chips"
        attributions={[
          {
            sourceId: "rates",
            name: "Rate supplier",
            url: "https://rates.example/",
            attributionText: "Required rate notice",
          },
        ]}
      />
    </IntegrationRegistryContext.Provider>,
  );
  expect(screen.getByRole("link", { name: /Required rate notice/ })).toHaveAttribute(
    "href",
    "https://rates.example/",
  );
  fireEvent.click(screen.getByRole("button", { name: "attributions" }));
  const dialog = screen.getByRole("dialog");
  expect(dialog.querySelector("img")).toBeNull();
  expect(dialog.querySelector("h2")?.nextElementSibling?.className).toContain(
    "MuiDialogContent-root",
  );
});

it("shares identical optional source labels without dropping distinct software grants", () => {
  const first = { ...delfi, sourceId: "first" };
  const second: Attribution = {
    ...delfi,
    sourceId: "second",
    licensing: {
      version: 1,
      bindings: [
        ...(delfi.licensing?.bindings ?? []),
        { scope: "software", subject: "Engine", license: { kind: "spdx", expression: "MIT" } },
      ],
    },
  };
  const { container } = render(
    <AttributionStrip provenanceDisplay="chips" attributions={[first, second]} variant="plain" />,
  );
  expect(container.textContent?.match(/DELFI/g)).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "attributions" }));
  expect(screen.getByRole("dialog").textContent).toContain("CC-BY-4.0");
  expect(screen.getByRole("dialog").textContent).toContain("MIT");
});
