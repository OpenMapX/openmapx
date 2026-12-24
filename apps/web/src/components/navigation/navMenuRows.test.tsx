import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ToggleRow } from "./navMenuRows";

it("tells whether a toggle row is on", async () => {
  const onToggle = vi.fn();
  render(<ToggleRow icon={null} label="Show traffic" checked onToggle={onToggle} />);

  const row = screen.getByRole("switch", { name: "Show traffic" });
  expect(row).toBeChecked();
  await userEvent.click(row);
  expect(onToggle).toHaveBeenCalledWith(false);
});
