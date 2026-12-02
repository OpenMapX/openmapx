// @vitest-environment jsdom

import { createOverlayStore } from "@openmapx/core";
import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { IntegrationRegistry } from "@openmapx/integration-framework";
import { IntegrationRegistryContext } from "@openmapx/integration-framework/react";
import { act, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";
import { DeclarativeLegend } from "./DeclarativeLegend";

const quakes: IntegrationMetadata = {
  id: "acme-quakes",
  name: "Acme quakes",
  enabled: true,
  isBuiltIn: false,
  domains: ["map-overlay"],
  frontend: {
    overlay: {
      legend: {
        kind: "categorical",
        titleKey: "legend.title",
        items: [
          { color: "#f00", labelKey: "legend.strong" },
          { color: "#0f0", labelKey: "common.close" },
          { color: "#00f", labelKey: "legend.unknown", label: "Weak" },
        ],
      },
    },
  },
};

const store = createOverlayStore({ overlayId: "acme-quakes", extra: {} });

function renderLegend(messages: Record<string, unknown>) {
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <IntegrationRegistryContext.Provider value={new IntegrationRegistry([quakes])}>
        <DeclarativeLegend integration={quakes} />
      </IntegrationRegistryContext.Provider>
    </NextIntlClientProvider>,
  );
  act(() => store.getState().openPanel());
}

afterEach(() => {
  act(() => store.getState().closePanel());
});

describe("DeclarativeLegend", () => {
  it("resolves its keys against the integration's messages, then the host's", () => {
    renderLegend({
      common: { close: "Close" },
      integrations: {
        "acme-quakes": { legend: { title: "Earthquakes", strong: "Strong" } },
      },
    });
    expect(screen.getByText("Earthquakes")).toBeInTheDocument();
    expect(screen.getByText("Strong")).toBeInTheDocument();
    expect(screen.getByText("Close")).toBeInTheDocument();
    expect(screen.getByText("Weak")).toBeInTheDocument();
  });

  it("shows the manifest's text or the integration's name, never a key", () => {
    renderLegend({});
    // The title and the two items without literal text.
    expect(screen.getAllByText("Acme quakes")).toHaveLength(3);
    expect(screen.getByText("Weak")).toBeInTheDocument();
    expect(screen.queryByText(/legend\.|common\./)).toBeNull();
  });
});
