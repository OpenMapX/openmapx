import type { ServiceAlert } from "@openmapx/mobility-core/transit";
import { expect, it, vi } from "vitest";
import { render, screen } from "@/test";
import { AlertCard } from "./AlertCard";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const alert: ServiceAlert = {
  id: "a",
  providers: ["transitous"],
  severity: "warning",
  title: "Buses replace trains",
  affectedRouteIds: [],
  affectedStopIds: [],
  activePeriods: [],
};

it("links the operator's page when it is a web address", () => {
  const url = "https://transit.example/works";
  const { rerender } = render(<AlertCard alert={{ ...alert, url }} />);
  expect(screen.getByRole("link", { name: "More information" }).getAttribute("href")).toBe(url);
  rerender(<AlertCard alert={{ ...alert, url: "javascript:alert(1)" }} />);
  expect(screen.queryByRole("link")).toBeNull();
});
