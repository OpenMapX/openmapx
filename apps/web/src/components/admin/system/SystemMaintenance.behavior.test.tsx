import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { job } from "../activity/__tests__/fixtures";
import { SystemMaintenance, SystemMaintenanceProvider } from "./SystemMaintenance";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://api.test" }),
}));
vi.mock("../shared/AdminToast", () => ({ useAdminToast: () => vi.fn() }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("keeps a queued check blocking another check across remounts", async () => {
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (init?.method === "POST") return Response.json({ ok: true, jobId: "check-job" });
    if (input.includes("/check-job?source=application"))
      return Response.json({ ...job({ id: "check-job" }), status: "running" });
    return Response.json({
      deployment: {
        dockerAvailable: true,
        composeRendered: true,
        hostControlConfigured: true,
        maintenanceReady: true,
      },
      release: {},
      images: [],
    });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (key: string) => (
    <QueryClientProvider client={client}>
      <SystemMaintenanceProvider>
        <SystemMaintenance key={key} />
      </SystemMaintenanceProvider>
    </QueryClientProvider>
  );
  const mounted = render(view("updates"));
  await waitFor(() => expect(screen.getByRole("button", { name: "Check now" })).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: "Check now" }));
  await screen.findByText("running");
  mounted.rerender(view("remounted"));
  expect(await screen.findByRole("button", { name: "Check now" })).toBeDisabled();
  expect(screen.getByText("Update check")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: /View job/ })).toHaveAttribute(
    "href",
    expect.stringContaining("job=check-job"),
  );
});

it("continues maintenance polling through cancel_pending until terminal completion", async () => {
  vi.useFakeTimers();
  let reads = 0;
  let posts = 0;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts += 1;
      return Response.json({ ok: true, jobId: "check-job" });
    }
    if (input.includes("/check-job?source=application")) {
      reads += 1;
      return Response.json({
        ...job({ id: "check-job", cancelable: false }),
        status: reads < 3 ? "cancel_pending" : "succeeded",
      });
    }
    return Response.json({
      deployment: {
        dockerAvailable: true,
        composeRendered: true,
        hostControlConfigured: true,
        maintenanceReady: true,
      },
      release: { currentReleaseId: "current" },
      images: [],
    });
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  try {
    render(
      <QueryClientProvider client={client}>
        <SystemMaintenance />
      </QueryClientProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByText("cancel pending")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check now" })).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(reads).toBe(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(screen.getByRole("button", { name: "Check now" })).not.toBeDisabled();
    const completedReads = reads;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(reads).toBe(completedReads);
    expect(posts).toBe(1);
  } finally {
    cleanup();
    client.clear();
  }
});

// Rejected and accepted checks: real QueryClient and mutations, controlled fetch, synthetic data.
const readyDeployment = {
  dockerAvailable: true,
  composeRendered: true,
  hostControlConfigured: true,
  maintenanceReady: true,
};
const agentImage = {
  id: "ops-agent",
  name: "Operations agent",
  image: "agent",
  containerState: "running",
  runningImageId: "agent",
  localImageId: "agent",
  updateAvailable: false,
  releaseMember: true,
  status: "up-to-date",
};
const checkedRelease = {
  configuredSelector: "stable",
  currentReleaseId: "old",
  availableReleaseId: "release-123",
  availableDigest: "a".repeat(64),
};

function tooManyRequests(headers: Record<string, string>, body: object = {}) {
  return new Response(JSON.stringify({ error: "Too many requests", retryAfter: 0, ...body }), {
    status: 429,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** Answers the status, refuses or accepts each check POST in turn and records every POST path. */
function installCheckFetch(options: {
  checkResponses?: Response[];
  status?: Record<string, unknown>;
}) {
  const posts: string[] = [];
  const calls = { jobReads: 0 };
  let checked = false;
  const checkResponses = [...(options.checkResponses ?? [])];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST") {
      posts.push(new URL(url).pathname);
      return checkResponses.shift() ?? Response.json({ ok: true, jobId: "check-job" });
    }
    if (url.includes("source=application")) {
      calls.jobReads += 1;
      checked = true;
      return Response.json(
        job({ id: "check-job", status: "succeeded", error: null, cancelable: false }),
      );
    }
    return Response.json({
      deployment: readyDeployment,
      release: checked ? checkedRelease : { configuredSelector: "stable", currentReleaseId: "old" },
      images: [agentImage],
      ...options.status,
    });
  });
  return { posts, calls };
}

async function settle(ms = 1) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function renderMaintenance() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <SystemMaintenance />
    </QueryClientProvider>,
  );
  return client;
}

it("shows a just-checked release as host steps and sends only the check", async () => {
  vi.useFakeTimers();
  const { posts } = installCheckFetch({});
  const client = renderMaintenance();
  try {
    await settle();
    expect(screen.queryByRole("region", { name: /on the host$/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    await settle(3_100);
    expect(screen.getByRole("region", { name: "Apply release-123 on the host" })).toBeVisible();
    for (const button of screen.getAllByRole("button"))
      if (!(button as HTMLButtonElement).disabled) fireEvent.click(button);
    await settle(1_000);
    // A web administrator can only check; applying, finishing, reverting and converging are the host's.
    expect(new Set(posts)).toEqual(new Set(["/api/admin/system/updates/check"]));
  } finally {
    cleanup();
    client.clear();
  }
});

it("keeps a busy rejection recoverable without disabling the retry", async () => {
  vi.useFakeTimers();
  const { posts, calls } = installCheckFetch({
    checkResponses: [
      Response.json(
        { error: "A maintenance operation is already active", jobId: "other-job" },
        { status: 409 },
      ),
    ],
  });
  const client = renderMaintenance();
  try {
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    await settle();
    expect(screen.getByRole("alert")).toHaveTextContent("Update check was not queued");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "A maintenance operation is already active",
    );
    expect(screen.getByRole("alert")).toHaveTextContent("once the active operation has finished");
    expect(screen.getByRole("button", { name: "Check now" })).not.toBeDisabled();
    // The conflicting job belongs to someone else; it is not adopted as this submission's job.
    expect(calls.jobReads).toBe(0);
    await settle(10_000);
    expect(posts).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    await settle(1_000);
    expect(posts).toHaveLength(2);
    expect(screen.queryByText("Update check was not queued")).toBeNull();
  } finally {
    cleanup();
    client.clear();
  }
});

const unusableRetryMetadata: [string, Record<string, string>, object][] = [
  [
    "a non-numeric Retry-After and negative body value",
    { "Retry-After": "soon" },
    { retryAfter: -5 },
  ],
  ["no retry metadata", {}, { error: "Too many requests" }],
  ["an implausibly long Retry-After", { "Retry-After": "999999999" }, {}],
  ["only a body retryAfter", {}, { error: "Too many requests", retryAfter: 5 }],
  [
    "an HTTP-date Retry-After",
    { "Retry-After": "Fri, 23 Oct 2026 08:00:20 GMT" },
    { error: "Too many requests", retryAfter: 20 },
  ],
];

it.each(unusableRetryMetadata)(
  "does not invent an indefinite disable for %s",
  async (_name, headers, body) => {
    vi.useFakeTimers();
    const { posts } = installCheckFetch({ checkResponses: [tooManyRequests(headers, body)] });
    const client = renderMaintenance();
    try {
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Check now" }));
      await settle();
      expect(screen.getByRole("alert")).toHaveTextContent("Too many requests");
      expect(screen.getByRole("button", { name: "Check now" })).not.toBeDisabled();
      expect(posts).toHaveLength(1);
    } finally {
      cleanup();
      client.clear();
    }
  },
);

it("does not present a host-unavailable 409 as an active operation", async () => {
  vi.useFakeTimers();
  const { posts, calls } = installCheckFetch({
    checkResponses: [
      Response.json(
        {
          error: "Host maintenance is unavailable through the operations agent.",
          deployment: { ...readyDeployment, maintenanceReady: false },
        },
        { status: 409 },
      ),
    ],
  });
  const client = renderMaintenance();
  try {
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    await settle();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Host maintenance is unavailable");
    expect(alert).not.toHaveTextContent("active operation");
    expect(alert).toHaveTextContent("host-control readiness");
    expect(screen.getByRole("button", { name: "Check now" })).not.toBeDisabled();
    expect(calls.jobReads).toBe(0);
    expect(posts).toHaveLength(1);
  } finally {
    cleanup();
    client.clear();
  }
});

it("shows a rejected check without tracking a job and re-enables it after the wait", async () => {
  vi.useFakeTimers();
  const { posts, calls } = installCheckFetch({
    checkResponses: [tooManyRequests({ "Retry-After": "12" }, { retryAfter: 12 })],
  });
  const client = renderMaintenance();
  try {
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    await settle();
    expect(screen.getByRole("alert")).toHaveTextContent("Too many requests");
    expect(screen.getByRole("alert")).toHaveTextContent("12 seconds");
    expect(screen.getByRole("button", { name: "Check now" })).toBeDisabled();
    expect(screen.queryByText("cancel pending")).not.toBeInTheDocument();
    await settle(12_500);
    expect(screen.getByRole("button", { name: "Check now" })).not.toBeDisabled();
    await settle(30_000);
    // Nothing was ever resubmitted automatically.
    expect(posts).toHaveLength(1);
    expect(calls.jobReads).toBe(0);
  } finally {
    cleanup();
    client.clear();
  }
});

it("clears the retry timer when the page is disposed during a wait", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async (_input: string, init?: RequestInit) =>
    init?.method === "POST"
      ? tooManyRequests({ "Retry-After": "30" })
      : Response.json({ deployment: readyDeployment, release: {}, images: [] }),
  );
  const client = renderMaintenance();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const timers = vi.spyOn(globalThis, "setTimeout");
  const cleared = vi.spyOn(globalThis, "clearTimeout");
  try {
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    await settle();
    expect(screen.getByRole("button", { name: "Check now" })).toBeDisabled();
    const { calls, results } = (
      timers as unknown as { mock: { calls: unknown[][]; results: { value: unknown }[] } }
    ).mock;
    const waitTimers = results.filter((_, index) => calls[index]?.[1] === 30_000);
    expect(waitTimers).toHaveLength(1);
    cleanup();
    expect(cleared).toHaveBeenCalledWith(waitTimers[0]?.value);
    await settle(31_000);
    expect(error).not.toHaveBeenCalled();
  } finally {
    error.mockRestore();
    timers.mockRestore();
    cleared.mockRestore();
    client.clear();
  }
});

it.each([
  {
    when: "a release is pinned",
    ready: true,
    release: { configuredSelector: "main", currentReleaseId: "pinned-release" },
    lines: ["Current release (pinned): pinned-release"],
  },
  {
    when: "the agent did not answer",
    ready: false,
    release: {},
    lines: [
      "Configured channel: unknown",
      "Current release (pinned): unknown",
      "Checked release: unknown",
    ],
  },
  {
    when: "no release is pinned",
    ready: true,
    release: { configuredSelector: "main" },
    lines: [
      "Configured channel: main",
      "Current release (pinned): none",
      "Checked release: not checked",
    ],
  },
])("shows the release selection when $when", async ({ ready, release, lines }) => {
  const deployment = {
    dockerAvailable: ready,
    composeRendered: ready,
    hostControlConfigured: true,
    maintenanceReady: ready,
  };
  vi.stubGlobal("fetch", async () => Response.json({ deployment, release, images: [] }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    render(
      <QueryClientProvider client={client}>
        <SystemMaintenance />
      </QueryClientProvider>,
    );
    for (const line of lines) expect(await screen.findByText(line)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /clear.*pin/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  } finally {
    cleanup();
    client.clear();
  }
});
