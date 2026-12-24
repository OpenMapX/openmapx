import { useStreetLevelStore } from "@openmapx/core";
import { expect, it, vi } from "vitest";
import { render, screen, userEvent } from "@/test";
import { EmbeddedLegendContext } from "../overlay/OverlayLegend";
import { StreetLevelLegend } from "./StreetLevelLegend";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("./useStreetLevelProviders", () => ({
  useStreetLevelProviders: () => ({
    providers: [{ id: "sample", name: "Sample", color: "#123456" }],
    isLoading: false,
  }),
}));
it("shows the single legend's hide action independently of the layer switch", async () => {
  useStreetLevelStore.setState({ panelOpen: true, layerVisible: true });
  const hide = vi.fn();
  const view = render(
    <EmbeddedLegendContext.Provider
      value={{
        label: null,
        action: (
          <button type="button" onClick={hide}>
            Hide legend
          </button>
        ),
      }}
    >
      <StreetLevelLegend />
    </EmbeddedLegendContext.Provider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Hide legend" }));
  expect(hide).toHaveBeenCalledOnce();
  expect(screen.getByRole("switch", { name: "streetLevel.toggleCoverage" })).toBeChecked();
  view.rerender(
    <EmbeddedLegendContext.Provider value={{ label: "streetLevel.coverage" }}>
      <StreetLevelLegend />
    </EmbeddedLegendContext.Provider>,
  );
  expect(screen.queryByRole("button", { name: "Hide legend" })).toBeNull();
  expect(screen.getByText("Sample")).toBeVisible();
  expect(screen.getByText("streetLevel.photo360")).toBeVisible();
  view.unmount();
  useStreetLevelStore.setState({ panelOpen: false, layerVisible: false });
});
