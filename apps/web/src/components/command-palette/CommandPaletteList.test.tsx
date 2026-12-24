import type { Command } from "@openmapx/command-palette";
import { expect, it, vi } from "vitest";
import { render, screen, within } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

import { CommandPaletteList } from "./CommandPaletteList";

const command = (id: string, group: Command["group"]): Command => ({
  id,
  group,
  label: id,
  iconKey: "layers",
  run: () => {},
});

it("ties the commands to their list, in named groups", () => {
  render(
    <CommandPaletteList
      defaultRows={[command("Satellite", "layers"), command("Traffic", "overlays")]}
      selectedId={null}
      onRun={() => {}}
    />,
  );

  const list = screen.getByRole("listbox", { name: "commandPalette.inputAriaLabel" });
  const groups = within(list).getAllByRole("group");
  expect(groups.map((group) => group.parentElement)).toEqual([list, list]);
  const layers = within(list).getByRole("group", { name: "commandPalette.groupLayers" });
  expect(within(layers).getByRole("option", { name: /Satellite/ }).parentElement).toBe(layers);
});
