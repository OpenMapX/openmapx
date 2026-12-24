import { useMeasurementStore } from "@integrations/overlay-tool-measurement/store";
import type { Command } from "@openmapx/command-palette";
import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CommandPaletteRow } from "./CommandPaletteRow";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

it("marks a map tool while it runs", () => {
  const command: Command = {
    id: "overlays.measurement",
    group: "overlays",
    label: "Measure",
    iconKey: "overlay",
    run: () => {},
  };
  render(<CommandPaletteRow command={command} selected={false} onRun={vi.fn()} />);
  expect(screen.queryByLabelText("commandPalette.active")).toBeNull();
  act(() => useMeasurementStore.getState().activate());
  expect(screen.getByLabelText("commandPalette.active")).toBeInTheDocument();
  act(() => useMeasurementStore.getState().deactivate());
  expect(screen.queryByLabelText("commandPalette.active")).toBeNull();
});
