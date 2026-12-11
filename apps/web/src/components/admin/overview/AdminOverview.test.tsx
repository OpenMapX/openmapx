import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, createTestQueryClient, render, screen, userEvent } from "@/test";
import fixtures from "../../../../e2e/admin-fixtures.json";
import { AdminToastProvider } from "../shared/AdminToast";
import { AdminOverview } from "./AdminOverview";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));
const client = createTestQueryClient();
afterEach(() => {
  cleanup();
  client.clear();
  vi.unstubAllGlobals();
});
it("renders the attention list with expandable detail, acknowledgement and credentials separately", async () => {
  const item = fixtures["/api/admin/overview"].attention[1];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      if (path === "/api/admin/attention") return Response.json({ items: [item] });
      if (path === "/api/admin/overview")
        return Response.json({ ...fixtures[path], attention: [item] });
      return Response.json((fixtures as Record<string, unknown>)[path]);
    }),
  );
  render(
    <QueryClientProvider client={client}>
      <AdminToastProvider>
        <AdminOverview />
      </AdminToastProvider>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("button", { name: item?.title })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Acknowledge" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: item?.title }));
  expect(screen.getByText(item?.detail ?? "")).toBeVisible();
  expect(screen.getByText("Credentials Overview")).toBeInTheDocument();
});
