import { render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SpeedLimitBadge } from "./SpeedLimitBadge";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

describe("SpeedLimitBadge", () => {
  it("renders nothing when speed limit is null", () => {
    expect(renderToStaticMarkup(<SpeedLimitBadge speedLimit={null} units="metric" />)).toBe("");
  });
  it("renders the limit", () => {
    render(<SpeedLimitBadge speedLimit={50} units="imperial" />);
    expect(screen.getByRole("img", { name: "Speed limit: 31 mph" })).toHaveTextContent("31");
  });
});
