import { expect, it, vi } from "vitest";
import { render, screen, userEvent, waitFor, within } from "@/test";
import { RecentJobsTable } from "./RecentJobsTable";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
const job = {
  id: "transit-123",
  startedAt: "2026-01-02T03:04:05Z",
  finishedAt: null,
  status: "running",
  trigger: "api",
  stages: [],
};
vi.mock("@/lib/admin/transitHooks", () => ({
  useTransitJobs: () => ({ data: { jobs: [job] } }),
  useTransitJobDetail: () => ({ data: job }),
}));
it("opens a named job drawer by keyboard and restores focus on close", async () => {
  render(<RecentJobsTable />);
  const trigger = screen.getByRole("button", { name: /Job detail transit-123/ });
  trigger.focus();
  await userEvent.keyboard("{Enter}");
  const dialog = await screen.findByRole("dialog", { name: "Job detail" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(trigger).toHaveAttribute("aria-expanded", "false");
});
