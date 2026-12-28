// @vitest-environment jsdom
import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { resolveAttributionLogo } from "@/lib/useAttributionLogoAssets";
import { buildPopupCreditsHtml, renderPopupCredits } from "./popupCredits";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

const delfi: Attribution = {
  sourceId: "delfi-de",
  name: "DELFI",
  url: "https://www.delfi.de/",
  licensing: {
    version: 1,
    bindings: [
      { scope: "data", subject: "Data", license: { kind: "spdx", expression: "CC-BY-4.0" } },
    ],
  },
};
const tfl: Attribution = {
  sourceId: "tfl",
  name: "Transport for London",
  licensing: {
    version: 1,
    bindings: [
      { scope: "data", subject: "Data", license: { kind: "spdx", expression: "OGL-UK-3.0" } },
    ],
  },
};
/** A road-works receipt as OpenConditions serves it, credited as changed data. */
const mobidata: Attribution = {
  sourceId: "de-bw-svzbw-events",
  name: "MobiData BW roadworks (Baden-Württemberg)",
  url: "https://api.mobidata-bw.de",
  attributionText: "MobiData BW / Ministerium für Verkehr Baden-Württemberg (SVZ-BW)",
  modified: true,
  licensing: {
    version: 1,
    bindings: [
      {
        scope: "data",
        subject: "MobiData BW roadworks (Baden-Württemberg)",
        license: {
          kind: "spdx",
          expression: "DL-DE-BY-2.0",
          url: "https://www.govdata.de/dl-de/by-2-0",
        },
      },
    ],
  },
};

const labels = { modified: "data modified" };

/** Visible credit text and links; the complete credits behind each surface's details action are compared apart. */
function read(html: string) {
  const root = document.createElement("div");
  root.innerHTML = html;
  for (const hidden of root.querySelectorAll('[aria-hidden="true"], details, button'))
    hidden.remove();
  return {
    text: (root.textContent ?? "").replace(/\s+/g, " ").trim(),
    links: [...root.querySelectorAll("a")].map((a) => [a.getAttribute("href"), a.textContent]),
  };
}

describe("buildPopupCreditsHtml", () => {
  it("links each source and its licence as a panel's credit strip does", () => {
    for (const receipts of [[delfi], [tfl], [mobidata], [delfi, tfl, mobidata]]) {
      const popup = read(renderPopupCredits(receipts, { labels }, "chips"));
      const strip = read(
        renderToStaticMarkup(
          <AttributionStrip provenanceDisplay="chips" attributions={receipts} variant="plain" />,
        ),
      );
      expect(popup.links).toEqual(strip.links);
      expect(popup.text).toBe(strip.text);
    }
  });

  it("keeps an unlinked source in the popup disclosure", () => {
    expect(read(renderPopupCredits([delfi], {}, "chips")).links).toEqual([
      ["https://www.delfi.de/", "DELFI, CC-BY-4.0"],
    ]);
    const html = renderPopupCredits([tfl], {}, "chips");
    expect(read(html).links).toEqual([]);
    const root = document.createElement("div");
    root.innerHTML = html;
    expect(root.querySelector("details ul")?.textContent).toContain("Transport for London");
  });

  it("keeps the complete credit, licence link and change notice one action away", () => {
    const root = document.createElement("div");
    root.innerHTML = buildPopupCreditsHtml([mobidata], { labels, detailsLabel: "Credits" });
    const details = root.querySelector("details");
    expect(details?.open).toBe(false);
    expect(details?.querySelector("summary")?.textContent).toBe("Credits");
    const full = details?.querySelector("ul")?.textContent ?? "";
    expect(full).toContain("MobiData BW / Ministerium für Verkehr Baden-Württemberg (SVZ-BW)");
    expect(full).toContain("data modified");
    expect(
      [...(details?.querySelectorAll("a") ?? [])].map((a) => a.getAttribute("href")),
    ).toContain("https://www.govdata.de/dl-de/by-2-0");
  });

  it("shows a notice a licence requires beside the content, with its links", () => {
    const required: Attribution = {
      sourceId: "custom",
      name: "City feed",
      url: "https://city.example/",
      licensing: {
        version: 1,
        bindings: [
          {
            scope: "data",
            subject: "Data",
            attribution: {
              placement: "visible",
              surfaces: ["content"],
              basis: "provider-terms",
              reviewedAt: "2026-10-14",
              evidenceUrls: ["https://city.example/terms"],
              reason: "Required visible source notice",
              compactText: '<a href="https://city.example/terms">Required City feed notice</a>',
            },
            license: {
              kind: "custom",
              id: "LicenseRef-city-terms",
              namespace: "city.example",
              name: "City terms",
              url: "https://city.example/terms",
            },
          },
        ],
      },
    };
    const { text, links } = read(buildPopupCreditsHtml([required], { labels }));
    expect(text).toContain("Required City feed notice");
    expect(links.map(([href]) => href)).toContain("https://city.example/terms");
  });

  it("retains both destinations for matching plain notices in popups and panels", () => {
    const receipts = ["first", "second"].map((id) => ({
      name: "Survey",
      sourceId: id,
      attributionText: "Survey office",
      url: `https://survey.example/${id}`,
    }));
    const popup = read(buildPopupCreditsHtml(receipts));
    const panel = read(renderToStaticMarkup(<AttributionStrip attributions={receipts} />));
    expect(popup.links).toEqual(panel.links);
    expect(popup.links.map(([href]) => href)).toEqual(receipts.map((r) => r.url));
  });

  it("names a source credited twice once, and nothing without credits", () => {
    expect(read(renderPopupCredits([delfi, { ...delfi }], {}, "chips")).links).toHaveLength(1);
    expect(buildPopupCreditsHtml([])).toBe("");
  });

  it("escapes source-supplied names", () => {
    const html = buildPopupCreditsHtml([{ sourceId: "x", name: '<img src=x onerror="1">' }]);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});

describe("installed source logos in popup credits", () => {
  const digest = "d".repeat(64);
  const acmeCredit: Attribution = {
    sourceId: "acme-src",
    name: "Acme",
    url: "https://acme.example/",
    licensing: {
      version: 1,
      bindings: [
        {
          scope: "data",
          subject: "Data",
          license: { kind: "spdx", expression: "CC-BY-4.0" },
          attribution: {
            placement: "visible",
            surfaces: ["content"],
            basis: "provider-terms",
            reviewedAt: "2026-10-14",
            evidenceUrls: ["https://acme.example/terms"],
            reason: "Visible source name",
            compactText: "Acme",
          },
        },
      ],
    },
  };
  function integration(name: string, logoAsset: string): IntegrationMetadata {
    return {
      id: "acme",
      name: "Acme",
      domains: ["map-overlay"],
      isBuiltIn: false,
      enabled: true,
      files: { digest, messageLocales: [] },
      dataSources: [
        {
          sourceId: "acme-src",
          name,
          url: "https://acme.example/",
          providerCountry: "DE",
          providerPrivacyUrl: "https://acme.example/privacy",
          logoAsset,
          licensing: { version: 1, bindings: [] },
        },
      ],
    };
  }
  const logoAssetsFor =
    (integrations: IntegrationMetadata[]) => (ref: Parameters<typeof resolveAttributionLogo>[0]) =>
      resolveAttributionLogo(ref, integrations, "https://api.example.test/");
  const images = (html: string) => {
    const root = document.createElement("div");
    root.innerHTML = html;
    return [...root.querySelectorAll("img")];
  };

  it("writes an installed source's logo into popup credits with the URL escaped", () => {
    const html = buildPopupCreditsHtml([acmeCredit], {
      logoAssets: logoAssetsFor([integration("Acme", "assets/logo.svg")]),
    });
    const [img, ...rest] = images(html);
    expect(rest).toHaveLength(0);
    expect(img?.getAttribute("src")).toBe(
      `https://api.example.test/api/integration-files/acme/${digest}/assets/logo.svg`,
    );
    expect(img?.getAttribute("alt")).toBe("Acme");
    expect(img?.className).toBe("omx-credits__logo");
    expect(img?.closest("a")?.getAttribute("href")).toBe("https://acme.example/");
    // The logo is the link, so the notice itself is not wrapped in another one.
    expect(img?.closest("a")?.parentElement?.closest("a")).toBeNull();
  });

  it("keeps a hostile source name and path inside their attributes", () => {
    const name = '"><img src=x onerror="alert(1)">';
    const html = buildPopupCreditsHtml([acmeCredit], {
      logoAssets: logoAssetsFor([integration(name, 'assets/" onerror="alert(1).svg')]),
    });
    const found = images(html);
    expect(found).toHaveLength(1);
    expect(found[0]?.getAttribute("alt")).toBe(name);
    expect(found[0]?.hasAttribute("onerror")).toBe(false);
    expect(found[0]?.getAttribute("src")).toBe(
      `https://api.example.test/api/integration-files/acme/${digest}/assets/%22%20onerror%3D%22alert(1).svg`,
    );
  });

  it("links an installed source's notice as a whole when its logo does not resolve", () => {
    const html = buildPopupCreditsHtml([acmeCredit], { logoAssets: logoAssetsFor([]) });
    expect(images(html)).toHaveLength(0);
    expect(read(html).links.map(([href]) => href)).toContain("https://acme.example/");
  });
});
it("collects optional credits and retains both sets of terms after merging", () => {
  const receipt = (notice: string): Attribution => ({
    ...delfi,
    licensing: {
      version: 1,
      bindings: [
        {
          scope: "data",
          subject: "Data",
          license: { kind: "spdx", expression: "CC-BY-4.0" },
          notice,
        },
      ],
    },
  });
  const html = buildPopupCreditsHtml([receipt("Notice A"), receipt("Notice B")]);
  expect(read(html).text).toBe("");
  expect(html).toContain("Notice A");
  expect(html).toContain("Notice B");
});
