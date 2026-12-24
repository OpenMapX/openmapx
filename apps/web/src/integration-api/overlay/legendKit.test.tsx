import { expect, it, vi } from "vitest";
import { render, screen, userEvent } from "@/test";
import { LegendChoice, LegendFilters, LegendStatus } from "./legendKit";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

it("announces filter state and reports the selected value", async () => {
  const onToggle = vi.fn();
  render(
    <LegendFilters
      label="Mode"
      selected={["rail"]}
      onToggle={onToggle}
      options={[
        { value: "rail", label: "Trains", color: "#ffff00" },
        { value: "bus", label: "Buses" },
      ]}
    />,
  );
  expect(screen.getByRole("button", { name: "Trains", pressed: true })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Buses", pressed: false }));
  expect(onToggle).toHaveBeenCalledWith("bus");
});

it("wraps short lists and switches to a menu without converting numeric values to strings", async () => {
  const options = [1, 2, 3, 4, 5].map((value) => ({ value, label: "Layer " + value }));
  const onChange = vi.fn();
  const onReselect = vi.fn();
  const view = render(
    <LegendChoice
      label="Layer"
      value={1}
      options={options.slice(0, 4)}
      onChange={onChange}
      onReselect={onReselect}
    />,
  );
  expect(screen.getByRole("group", { name: "Layer" })).toHaveStyle({ flexWrap: "wrap" });
  await userEvent.click(screen.getByRole("button", { name: "Layer 1", pressed: true }));
  expect(onReselect).toHaveBeenCalledOnce();
  view.rerender(<LegendChoice label="Layer" value={1} options={options} onChange={onChange} />);
  await userEvent.click(screen.getByRole("combobox", { name: "Layer" }));
  await userEvent.click(screen.getByRole("option", { name: "Layer 5" }));
  expect(onChange).toHaveBeenCalledWith(5);
});

it("distinguishes an unavailable layer from an empty result", () => {
  const view = render(<LegendStatus state="unavailable" />);
  expect(screen.getByRole("status")).toHaveTextContent("Not available right now");
  view.rerender(<LegendStatus state="empty" />);
  expect(screen.getByRole("status")).toHaveTextContent("Nothing in this area");
});

it("announces why a layer is empty, but not the age of its data", () => {
  const { rerender } = render(<LegendStatus state="unavailable" />);
  expect(screen.getByRole("status")).toBeVisible();
  rerender(<LegendStatus state="updated" at={Date.now()} />);
  expect(screen.queryByRole("status")).toBeNull();
});
