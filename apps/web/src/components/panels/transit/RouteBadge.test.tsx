import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { RouteBadge } from "./RouteBadge";

const chip = (name: string) =>
  getComputedStyle(screen.getByText(name).closest(".MuiChip-root") ?? document.body);

it("draws the route's own colours, and readable text when it has none", () => {
  render(
    <>
      <RouteBadge shortName="U1" mode="subway" color="0055AA" textColor="FFCC00" />
      <RouteBadge shortName="U2" mode="subway" color="0055AA" />
    </>,
  );
  expect(chip("U1").backgroundColor).toBe("rgb(0, 85, 170)");
  expect(chip("U1").color).toBe("rgb(255, 204, 0)");
  expect(chip("U2").color).toBe("rgb(255, 255, 255)");
});

it("keeps other text of a feed's colour fields out of the style sheet", () => {
  const injected = "000000;background-image:url(https://feed.example/)";
  render(<RouteBadge shortName="U3" mode="subway" color={injected} textColor={injected} />);
  expect(chip("U3").backgroundColor).toBe("rgb(229, 57, 53)");
  expect(document.head.textContent).not.toContain("feed.example");
});
