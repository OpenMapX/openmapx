import { beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@/test";
import { adminTestHistory } from "@/test/adminNavigation";
import { TransitWorkspace } from "./TransitWorkspace";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

vi.mock(
  "next/navigation",
  async () => (await import("@/test/adminNavigation")).adminNavigationMock,
);
vi.mock("@/lib/admin/accountAdmin", () => ({
  useAccountAdmin: () => ({ actorId: "actor", apiUrl: "http://data.test" }),
}));
vi.mock("../services/TransitSourcesSection", () => ({
  TransitSourcesSection: () => <div>Source editor</div>,
}));
vi.mock("./LockfileCard", () => ({ LockfileCard: () => <div>Pin editor</div> }));
vi.mock("./TransitPipelinePage", () => ({ TransitPipelinePage: () => <div>Pipeline status</div> }));
beforeEach(() => {
  adminTestHistory.reset("/admin/data/transit");
});
it("has one mounted owner at a time and respects tab history", () => {
  render(<TransitWorkspace />);
  expect(screen.getByText("Source editor")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("tab", { name: "Catalog" }));
  expect(screen.getByText("Pin editor")).toBeInTheDocument();
  expect(screen.queryByText("Source editor")).toBeNull();
  act(() => adminTestHistory.back());
  expect(screen.getByText("Source editor")).toBeInTheDocument();
});
it("keeps the host instructions accessible from a direct link", () => {
  adminTestHistory.reset("/admin/data/transit?tab=credentials");
  render(<TransitWorkspace />);
  expect(screen.getByText("openmapx data generate-api-keys")).toBeInTheDocument();
});
