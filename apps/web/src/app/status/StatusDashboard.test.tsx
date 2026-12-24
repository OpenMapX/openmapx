import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render, screen, userEvent } from "@/test";
import StatusDashboard from "./StatusDashboard";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "https://api.test" }),
}));

const fetchMock = vi.fn();

beforeEach(() => vi.stubGlobal("fetch", fetchMock));
afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

it("words the states and groups, and keeps the last result when a refresh fails", async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({
      timestamp: "2026-12-24T01:00:00Z",
      services: [
        { id: "db", name: "PostgreSQL", category: "Infrastructure", status: "up", responseTime: 9 },
        { id: "motis", name: "MOTIS", category: "live-transit", status: "down" },
        { id: "acme", name: "Acme", category: "acme-things", status: "unconfigured" },
      ],
    }),
  );
  render(<StatusDashboard />);

  expect(await screen.findByRole("heading", { name: "Live transit" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "acme-things" })).toBeInTheDocument();
  expect(screen.getByText("1 operational")).toBeInTheDocument();
  expect(screen.getByText("Down")).toBeInTheDocument();

  fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  const refreshFailed = "The status could not be refreshed. This is the last known result.";
  expect(await screen.findByText(refreshFailed)).toBeInTheDocument();
  expect(screen.getByText("PostgreSQL")).toBeInTheDocument();

  // The API itself may only have an older result, or a fresh one again.
  for (const stale of [true, false]) {
    fetchMock.mockResolvedValueOnce(
      Response.json({ timestamp: "2026-12-24T01:00:00Z", services: [], stale }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("0 operational");
    expect(screen.queryByText(refreshFailed) !== null).toBe(stale);
  }
});
