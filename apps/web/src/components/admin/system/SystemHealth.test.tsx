import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { job } from "../activity/__tests__/fixtures";
import { SystemHealth } from "./SystemHealth";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://api.test" }),
}));

const clients: QueryClient[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const reportId = "11111111-1111-4111-8111-111111111111";
const checksId = "22222222-2222-4222-8222-222222222222";
const runningId = "33333333-3333-4333-8333-333333333333";
const checks = [{ id: "service.health:valhalla", status: "fail", message: "Unhealthy" }];
const report = job({
  id: reportId,
  type: "system.diagnostics.collect",
  status: "succeeded",
  payload: { report: true },
  finishedAt: "2026-12-10T09:00:00.000Z",
  result: {
    checks,
    reportSummary: {
      bytes: 2048,
      sections: { instance: "available", host: "unavailable", laterSection: "available" },
      omitted: ["host: agent unavailable"],
      logServices: ["valhalla"],
    },
  },
});
const latestChecks = job({
  id: checksId,
  type: "system.diagnostics.collect",
  status: "succeeded",
  payload: { report: false },
  createdAt: "2026-12-10T10:00:00.000Z",
  finishedAt: "2026-12-10T10:00:01.000Z",
  result: { checks: [{ id: "env.mode", status: "pass", message: "Ready" }] },
});

function installFetch({
  completed = [report],
  active = false,
  unavailable = false,
  conflict = false,
}: {
  completed?: ReturnType<typeof job>[];
  active?: boolean;
  unavailable?: boolean;
  conflict?: boolean;
} = {}) {
  const posts: unknown[] = [];
  const reads: string[] = [];
  const state = { running: active };
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      if (conflict)
        return Response.json(
          { error: "Diagnostics already running", jobId: runningId },
          { status: 409 },
        );
      state.running = true;
      return Response.json({ ok: true, jobId: runningId });
    }
    reads.push(`${url.pathname}${url.search}`);
    if (url.pathname === "/api/admin/system/storage")
      return unavailable
        ? Response.json({ unavailable: "agent_unavailable" }, { status: 503 })
        : Response.json({
            measuredAt: "2026-12-10T09:00:00.000Z",
            filesystems: [
              {
                id: "data",
                totalBytes: 1024,
                freeBytes: 256,
                totalInodes: 100,
                freeInodes: 25,
                sharedWith: ["backups"],
                level: "warning",
              },
            ],
          });
    const running = job({
      id: runningId,
      type: "system.diagnostics.collect",
      status: state.running ? "running" : "succeeded",
      result: state.running ? null : { checks },
    });
    if (url.pathname === "/api/admin/jobs") {
      const entries =
        url.searchParams.get("status") === "active" ? (state.running ? [running] : []) : completed;
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      return Response.json({
        jobs: entries
          .slice(offset, offset + limit)
          .map(({ result: _r, logs: _l, stages: _s, ...entry }) => ({
            ...entry,
            actor: null,
          })),
        total: entries.length,
      });
    }
    const detail = [...completed, running].find((entry) => url.pathname.endsWith(`/${entry.id}`));
    if (detail) return Response.json(detail);
    throw new Error(`Unexpected request: ${url}`);
  });
  return { posts, reads, state };
}

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <SystemHealth />
    </QueryClientProvider>,
  );
}

describe("SystemHealth", () => {
  it("shows shared storage, checks with accessible statuses, and only the report summary", async () => {
    const { reads } = installFetch();
    mount();
    expect(await screen.findByText("data")).toBeVisible();
    expect(screen.getByText("shared with backups")).toBeVisible();
    expect(screen.getByText("256 B free of 1.0 KB")).toBeVisible();
    expect(screen.getByText("Free inodes: 25")).toBeVisible();
    expect(await screen.findByText("service.health:valhalla")).toBeVisible();
    expect(screen.getByRole("img", { name: "Fail" })).toBeVisible();
    expect(screen.getByText("Unhealthy")).toBeVisible();
    expect(
      screen.getByText("Filtered for secrets and personal data. Read it before you share it."),
    ).toBeVisible();
    expect(await screen.findByText("Host: Unavailable")).toBeVisible();
    expect(screen.getByText("Instance: Available")).toBeVisible();
    expect(screen.getByText("laterSection: Available")).toBeVisible();
    expect(screen.getByText("host: agent unavailable")).toBeVisible();
    expect(screen.getByText("valhalla")).toBeVisible();
    const download = screen.getByRole("link", { name: "Download" });
    expect(download).toHaveAttribute(
      "href",
      `http://api.test/api/admin/system/diagnostics/${reportId}/report`,
    );
    // A refused download opens apart from this page instead of replacing it.
    expect(download).toHaveAttribute("target", "_blank");
    expect(download).toHaveAttribute("rel", "noopener");
    expect(screen.getByRole("link", { name: "Data" })).toHaveAttribute("href", "/admin/data");
    expect(screen.getByRole("link", { name: "Backups" })).toHaveAttribute(
      "href",
      "/admin/system/backups",
    );
    expect(
      reads.some(
        (read) =>
          read.includes("status=completed") &&
          read.includes("type=system.diagnostics.collect") &&
          read.includes("limit=5") &&
          read.includes("source=application"),
      ),
    ).toBe(true);
    expect(reads.some((read) => read.endsWith("/report"))).toBe(false);
    expect(screen.getByText("openmapx system diagnostics --offline").tagName).toBe("CODE");
  });

  it("sets the report's lists in the card's body type", async () => {
    installFetch();
    mount();
    const lists = [
      await screen.findByText("Host: Unavailable"),
      screen.getByText("host: agent unavailable"),
      screen.getByText((_, node) => node?.tagName === "LI" && node.textContent === "valhalla"),
    ].map((entry) => entry.closest("ul"));
    for (const list of lists) expect(list).toHaveClass("MuiTypography-body2");
  });

  it("skips cancelled jobs and retains the latest report when newer checks have no report", async () => {
    installFetch({
      completed: [
        job({ id: "cancelled", type: "system.diagnostics.collect", status: "cancelled" }),
        latestChecks,
        report,
      ],
    });
    mount();
    expect(await screen.findByText("env.mode")).toBeVisible();
    expect(screen.queryByText("service.health:valhalla")).not.toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Download" })).toHaveAttribute(
      "href",
      expect.stringContaining(reportId),
    );
  });

  it("finds the newest report beyond the five newest completed runs", async () => {
    const runs = Array.from({ length: 60 }, (_, index) =>
      job({
        id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        type: "system.diagnostics.collect",
        status: "succeeded",
        payload: { report: false },
        finishedAt: "2026-12-10T10:00:01.000Z",
        result: { checks: [{ id: "env.mode", status: "pass", message: "Ready" }] },
      }),
    );
    const { reads } = installFetch({ completed: [...runs, report] });
    mount();
    expect(await screen.findByText("env.mode")).toBeVisible();
    expect(await screen.findByRole("link", { name: "Download" })).toHaveAttribute(
      "href",
      expect.stringContaining(reportId),
    );
    expect(reads.some((read) => read.includes("offset=50"))).toBe(true);
    expect(reads.filter((read) => read.startsWith("/api/admin/jobs/")).length).toBeLessThan(5);
  });

  it("shows stored checks that carry a key this release does not know", async () => {
    installFetch({
      completed: [
        job({
          id: checksId,
          type: "system.diagnostics.collect",
          status: "succeeded",
          payload: { report: false },
          finishedAt: "2026-12-10T10:00:01.000Z",
          result: {
            checks: [{ id: "env.mode", status: "warn", message: "Later", severity: "minor" }],
          },
        }),
      ],
    });
    mount();
    expect(await screen.findByText("env.mode")).toBeVisible();
    expect(screen.getByRole("img", { name: "Warning" })).toBeVisible();
    expect(screen.queryByText("The latest checks are unavailable.")).not.toBeInTheDocument();
  });

  it.each([
    [false, "Run checks"],
    [true, "Create report"],
  ] as const)(
    "submits report=%s and disables both actions while the job runs",
    async (want, label) => {
      const { posts, state } = installFetch({ completed: [] });
      mount();
      const button = screen.getByRole("button", { name: label });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      await waitFor(() => expect(posts).toEqual([{ report: want }]));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Run checks" })).toBeDisabled(),
      );
      expect(screen.getByRole("button", { name: "Create report" })).toBeDisabled();
      expect(await screen.findByRole("link", { name: /View job/ })).toHaveAttribute(
        "href",
        expect.stringContaining("jobSource=application"),
      );
      state.running = false;
      await waitFor(
        () => expect(screen.getByRole("button", { name: "Run checks" })).toBeEnabled(),
        { timeout: 4_000 },
      );
    },
  );

  it("detects a job started elsewhere", async () => {
    installFetch({ active: true });
    mount();
    expect(await screen.findByText("Diagnostics are running.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Run checks" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Create report" })).toBeDisabled();
  });

  it("distinguishes no report from unavailable storage and keeps diagnostics usable", async () => {
    installFetch({ completed: [], unavailable: true });
    mount();
    expect(await screen.findByText("Unavailable")).toBeVisible();
    expect(
      await screen.findByText("No report yet. Create one to preview and download it."),
    ).toBeVisible();
    expect(screen.getByText("No checks yet.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Create report" })).toBeEnabled();
  });

  it("says when none of the recent runs succeeded instead of claiming no checks ran", async () => {
    installFetch({
      completed: [
        job({ id: "failed", type: "system.diagnostics.collect", status: "failed" }),
        job({ id: "cancelled", type: "system.diagnostics.collect", status: "cancelled" }),
      ],
    });
    mount();
    expect(
      await screen.findByText(
        "None of the recent diagnostics runs succeeded. Run the checks again.",
      ),
    ).toBeVisible();
    expect(screen.queryByText("No checks yet.")).not.toBeInTheDocument();
  });

  it("shows a conflict message without automatically repeating the submission", async () => {
    const { posts } = installFetch({ conflict: true });
    mount();
    await waitFor(() => expect(screen.getByRole("button", { name: "Run checks" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Run checks" }));
    expect(await screen.findByText("Diagnostics already running")).toBeVisible();
    expect(posts).toEqual([{ report: false }]);
  });
});
