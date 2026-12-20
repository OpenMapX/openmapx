import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminJobHref } from "@/lib/admin/adminJobNavigation";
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

it("names All in the Source filter when no source is chosen", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ jobs: [], total: 0 }));
  mount(<JobList />);
  expect(screen.getByLabelText("Source")).toHaveTextContent("All");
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
  const trigger = await screen.findByRole("button", { name: "Open job job-1" });
  fireEvent.click(trigger);
  expect(screen.getByRole("region", { name: "Selected job" })).toHaveFocus();
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(trigger);
  expect(screen.getByRole("region", { name: "Selected job" })).toHaveFocus();
  expect(history.read()).toContain("jobSource=application");
  fireEvent.click(screen.getByRole("button", { name: "Close job details" }));
  expect(trigger).toHaveFocus();
  expect(history.read()).toBe("/admin/activity?tab=jobs&source=application&type=service.restart");
});

it("treats source only as a filter even when a job ID is present", async () => {
  history.reset("/admin/activity?tab=jobs&job=job-1&source=data-manager");
  const fetcher = vi.fn(async () => Response.json({ jobs: [], total: 0 }));
  vi.stubGlobal("fetch", fetcher);
  mount(<JobList />);
  await waitFor(() => expect(fetcher).toHaveBeenCalled());
  expect(fetcher.mock.calls[0]).toEqual(
    expect.arrayContaining([expect.stringContaining("source=data-manager")]),
  );
  expect(screen.queryByRole("button", { name: "Close job details" })).toBeNull();
});

it("opens and closes a job link without filtering the list", async () => {
  history.reset(adminJobHref({ id: "job-1", source: "data-manager" }));
  const urls: URL[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/jobs")) {
      urls.push(url);
      return Response.json({ jobs: [], total: 0 });
    }
    return Response.json(job({ source: "data-manager", status: "succeeded", cancelable: false }));
  });
  mount(<JobList />);
  await waitFor(() => expect(urls.length).toBeGreaterThan(0));
  expect(urls.every((url) => !url.searchParams.has("source"))).toBe(true);
  expect(screen.getByLabelText("Source")).not.toHaveTextContent("Data manager");
  fireEvent.click(screen.getByRole("button", { name: "Close job details" }));
  expect(history.read()).toBe("/admin/activity?tab=jobs");
});

it("applies typed types on blur without Enter", async () => {
  history.reset("/admin/activity?tab=jobs&source=integration-task&page=3");
  const urls: URL[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    urls.push(new URL(input));
    return Response.json({ jobs: [], total: 0 });
  });
  mount(<JobList />);
  await userEvent.type(screen.getByRole("combobox", { name: "Type" }), "demo:refresh");
  await userEvent.tab();
  await waitFor(() =>
    expect(urls.some((url) => url.searchParams.get("type") === "demo:refresh")).toBe(true),
  );
  expect(history.read()).not.toContain("page=");
});

it("shows invalid typed types and keeps the error visible after blur", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ jobs: [], total: 0 }));
  mount(<JobList />);
  const input = screen.getByRole("combobox", { name: "Type" });
  await userEvent.type(input, "Demo:Refresh");
  expect(input).toHaveAttribute("aria-invalid", "true");
  expect(screen.getByText(/Use 1–128 lowercase/)).toBeInTheDocument();
  await userEvent.tab();
  expect(input).toHaveValue("Demo:Refresh");
  expect(input).toHaveAttribute("aria-invalid", "true");
  expect(history.read()).not.toContain("type=");
});

it("clears an applied free-text type when the text is deleted and blurred", async () => {
  history.reset("/admin/activity?tab=jobs&source=integration-task&type=demo%3Arefresh&page=3");
  vi.stubGlobal("fetch", async () => Response.json({ jobs: [], total: 0 }));
  mount(<JobList />);
  await userEvent.clear(screen.getByRole("combobox", { name: "Type" }));
  await userEvent.tab();
  expect(history.read()).not.toContain("type=");
  expect(history.read()).not.toContain("page=");
});

it.each([
  ["integration-task", "demo:refresh", "Application"],
  ["application", "service.restart", "Scheduled task"],
  ["data-manager", "transit.import", "Application"],
] as const)("clears a type from %s (%s) when selecting %s", async (source, type, nextSource) => {
  history.reset(`/admin/activity?tab=jobs&source=${source}&type=${type}&page=3`);
  vi.stubGlobal("fetch", async () => Response.json({ jobs: [], total: 0 }));
  mount(<JobList />);
  fireEvent.mouseDown(screen.getByLabelText("Source"));
  fireEvent.click(await screen.findByRole("option", { name: nextSource }));
  expect(history.read()).not.toContain("type=");
  expect(history.read()).not.toContain("page=");
  expect(screen.getByRole("combobox", { name: "Type" })).toHaveValue("");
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
