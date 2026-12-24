import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { BottomNotice } from "./BottomNotice";

it("stacks persistent notices ahead of temporary ones in the same slot", () => {
  render(
    <>
      <div data-testid="stack" id="bottom-notices" />
      <BottomNotice open message="Back online" />
      <BottomNotice open persistent message="Update available" />
    </>,
  );
  const stack = screen.getByTestId("stack");
  const update = screen.getByText("Update available").closest(".MuiSnackbar-root");
  const temporary = screen.getByText("Back online").closest(".MuiSnackbar-root");
  expect(update?.parentElement).toBe(stack);
  expect(temporary?.parentElement).toBe(stack);
  expect(update).toHaveStyle({ order: "0" });
  expect(temporary).toHaveStyle({ order: "1" });
});
