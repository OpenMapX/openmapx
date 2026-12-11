import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, userEvent, waitFor } from "@/test";
import { adminTestHistory as history } from "@/test/adminNavigation";
import { JobDetail } from "../JobDetail";
import { JobList } from "../JobList";
import { job } from "./fixtures";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock(
  "next/navigation",
  async () => (await import("@/test/adminNavigation")).adminNavigationMock,
);
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://api.test" }),
}));
const clients: QueryClient[] = [];
beforeEach(() => history.reset("/admin/activity?tab=jobs"));
function mount(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.unstubAllGlobals();
});

it("keeps source and type filters in the URL and sends both through the SDK", async () => {
  const urls: URL[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    urls.push(new URL(input));
    return Response.json({ jobs: [], total: 0 });
  });
  mount(<JobList />);
  fireEvent.mouseDown(screen.getByLabelText("Source"));
  fireEvent.click(await screen.findByRole("option", { name: "Application" }));
  const type = screen.getByRole("combobox", { name: "Type" });
  await userEvent.click(type);
  fireEvent.click(await screen.findByRole("option", { name: "Restart service" }));
  expect(history.read()).toContain("source=application");
  expect(history.read()).toContain("type=service.restart");
  await waitFor(() =>
    expect(
      urls.some(
        (url) =>
          url.searchParams.get("source") === "application" &&
          url.searchParams.get("type") === "service.restart",
      ),
    ).toBe(true),
  );
});

it("accepts a source-qualified integration type and restores it from the URL", async () => {
  history.reset("/admin/activity?tab=jobs&source=integration-task&page=3");
  const urls: URL[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    urls.push(new URL(input));
    return Response.json({ jobs: [], total: 0 });
  });
  mount(<JobList />);
  await userEvent.type(screen.getByRole("combobox", { name: "Type" }), "demo:refresh{Enter}");
  await waitFor(() =>
    expect(
      urls.some(
        (url) =>
          url.searchParams.get("type") === "demo:refresh" && url.searchParams.get("offset") === "0",
      ),
    ).toBe(true),
  );
  expect(history.read()).toContain("type=demo%3Arefresh");
  expect(history.read()).not.toContain("page=");
});

it("keeps list filters while opening and closing a selected job", async () => {
  history.reset("/admin/activity?tab=jobs&source=application&type=service.restart");
  const {
    result: _,
    logs: __,
    stages: ___,
    ...row
  } = job({ type: "service.restart", status: "succeeded", cancelable: false });
  vi.stubGlobal("fetch", async (input: string) =>
    new URL(input).pathname.endsWith("/jobs")
      ? Response.json({ jobs: [{ ...row, actor: null }], total: 1 })
      : Response.json(job({ status: "succeeded", cancelable: false })),
  );
  mount(<JobList />);
  fireEvent.click(await screen.findByRole("button", { name: "Open job job-1" }));
  expect(history.read()).toContain("jobSource=application");
  fireEvent.click(screen.getByRole("button", { name: "Close job details" }));
  expect(history.read()).toBe("/admin/activity?tab=jobs&source=application&type=service.restart");
});

it("names actorless application jobs as Watchdog or System and keeps named actors", async () => {
  const { result: _, logs: __, stages: ___, ...row } = job();
  vi.stubGlobal("fetch", async () =>
    Response.json({
      jobs: [
        { ...row, id: "watchdog", initiator: "watchdog", actor: null },
        { ...row, id: "system", initiator: null, actor: null },
        {
          ...row,
          id: "admin",
          initiator: "watchdog",
          createdBy: "user",
          actor: { id: "user", name: "Ada", email: "ada@example.test" },
        },
      ],
      total: 3,
    }),
  );
  mount(<JobList />);
  expect(await screen.findByText("Watchdog")).toBeInTheDocument();
  expect(screen.getByText("System")).toBeInTheDocument();
  expect(screen.getByText("Ada")).toBeInTheDocument();
});

it("links a failed application job to the page that can safely start it again", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json(
      job({
        status: "failed",
        type: "service.restart",
        payload: { service: "valhalla" },
        cancelable: false,
      }),
    ),
  );
  mount(<JobDetail jobId="job-1" source="application" />);
  expect(await screen.findByRole("link", { name: /Start again from/ })).toHaveAttribute(
    "href",
    "/admin/system/services/valhalla",
  );
});

it.each([
  { source: "application" as const, status: "succeeded" as const },
  { source: "data-manager" as const, status: "failed" as const },
])("offers no start-again link for $source $status", async ({ source, status }) => {
  vi.stubGlobal("fetch", async () =>
    Response.json(
      job({
        source,
        status,
        type: "service.restart",
        payload: { service: "valhalla" },
        cancelable: false,
      }),
    ),
  );
  mount(<JobDetail jobId="job-1" source={source} />);
  await screen.findByText(/Duration:/);
  expect(screen.queryByRole("link", { name: /Start again from/ })).not.toBeInTheDocument();
});
