import { SERVICE_ACTIONS } from "@openmapx/core/ops";
import { en } from "@openmapx/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { job } from "@/components/admin/activity/__tests__/fixtures";
import { AdminDraftProvider } from "@/lib/admin/AdminDraftProvider";
import { AdminJobEffectsProvider } from "@/lib/admin/adminJobEffects";
import {
  act,
  cleanup,
  createTestQueryClient,
  fireEvent,
  nth,
  render,
  screen,
  waitFor,
} from "@/test";
import { adminTestHistory } from "@/test/adminNavigation";
import { RequiredServicesPanel } from "../integrations/RequiredServicesPanel";
import { ServiceCatalog } from "./ServiceCatalog";
import { ServiceCredentials } from "./ServiceCredentials";
import { ServiceDetail } from "./ServiceDetail";

vi.mock(
  "next/navigation",
  async () => (await import("@/test/adminNavigation")).adminNavigationMock,
);

import { ServiceSelectionEditor } from "./ServiceSelectionEditor";

async function chooseAction(label: string) {
  fireEvent.mouseDown(screen.getByRole("combobox", { name: "Action" }));
  fireEvent.click(await screen.findByRole("option", { name: label }));
}
const availableActions = Object.fromEntries(
  SERVICE_ACTIONS.map((action) => [
    action,
    { available: true, execution: "direct", reason: null, workflow: null },
  ]),
);
it("starts the service inventory with rows and keeps persistent roots on Deployment", async () => {
  setup();
  mount(<ServiceCatalog />);
  expect(await screen.findByRole("link", { name: "Demo" })).toBeVisible();
  expect(screen.queryByLabelText("Selected root service IDs")).toBeNull();
  expect(screen.queryByText("Bulk Actions")).toBeNull();
  expect(screen.getByRole("link", { name: "Deployment" })).toHaveAttribute(
    "href",
    "/admin/system/deployment",
  );
});
it("mounts the inline log pane from an addressable tab and disposes it on a tab switch", async () => {
  setup();
  adminTestHistory.reset("/admin/system/services/demo?tab=logs");
  mount(<ServiceDetail id="demo" />);
  expect(await screen.findByText("Inline service logs")).toBeInTheDocument();
  expect(screen.getByRole("tab", { name: "Logs" })).toHaveAttribute("aria-selected", "true");
  fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
  expect(screen.queryByText("Inline service logs")).toBeNull();
});
it("does not expand reviewed Build All targets when the inventory refreshes", async () => {
  let expanded = false;
  const service = {
    id: "demo",
    name: "Demo",
    version: "1",
    quality: "built-in",
    provides: [],
    consumes: [],
    enabled: true,
    isBuiltIn: true,
    status: "running",
    health: "none",
    restartCount: null,
    startedAt: null,
    drift: null,
    actions: availableActions,
  };
  const requests = setup((url, init) =>
    url.pathname === "/api/admin/services"
      ? Response.json({
          acquisition: { state: "available", reason: null },
          services: expanded ? [service, { ...service, id: "late", name: "Late" }] : [service],
          capabilityInventory: { recognized: [], unrecognized: [] },
          summary: { running: expanded ? 2 : 1, stopped: 0, unknown: 0, total: expanded ? 2 : 1 },
        })
      : url.pathname.endsWith("/bulk-action") && init.method === "POST"
        ? Response.json({ ok: true, jobId: "job-1" })
        : undefined,
  );
  const { qc } = mount(<ServiceCatalog />);
  await screen.findByRole("link", { name: "Demo" });
  fireEvent.click(screen.getByRole("button", { name: "Build All" }));
  await screen.findByRole("button", { name: "Build reviewed targets" });
  expanded = true;
  await act(() => qc.invalidateQueries({ queryKey: ["admin", "services", apiUrl, "list"] }));
  fireEvent.click(screen.getByRole("button", { name: "Build reviewed targets" }));
  await waitFor(() =>
    expect(requests.some((request) => request.url.pathname.endsWith("/bulk-action"))).toBe(true),
  );
  const request = requests.find((entry) => entry.url.pathname.endsWith("/bulk-action"));
  expect(JSON.parse(String(request?.init.body))).toEqual({
    action: "build",
    serviceIds: ["demo"],
    continueOnError: true,
  });
});

it("confirms immutable image staging and reuses the request key after a lost response", async () => {
  let attempts = 0;
  const requests = setup((url) => {
    if (url.pathname === "/api/admin/services/images/pull") {
      attempts++;
      return attempts === 1
        ? Response.json({ error: "Connection interrupted" }, { status: 503 })
        : Response.json({ ok: true, jobId: "staged-images" }, { status: 202 });
    }
    return undefined;
  });
  mount(<ServiceCatalog />);
  await screen.findByRole("link", { name: "Demo" });
  fireEvent.click(screen.getByRole("checkbox", { name: "Select demo" }));
  await chooseAction("Stage selected images");
  fireEvent.click(screen.getByRole("button", { name: "Stage selected images" }));
  expect(
    await screen.findByText(/Configured tags and running containers stay unchanged/),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Stage images" }));
  await waitFor(() => expect(attempts).toBe(1));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Stage images" })).not.toBeDisabled(),
  );
  fireEvent.click(screen.getByRole("button", { name: "Stage images" }));
  await waitFor(() => expect(attempts).toBe(2));
  const staged = requests.filter((request) => request.url.pathname.endsWith("/images/pull"));
  expect(staged.map((request) => JSON.parse(String(request.init.body)))).toEqual([
    { serviceIds: ["demo"] },
    { serviceIds: ["demo"] },
  ]);
  expect(new Headers(nth(staged, 0).init.headers).get("idempotency-key")).toBeTruthy();
  expect(new Headers(nth(staged, 0).init.headers).get("idempotency-key")).toBe(
    new Headers(nth(staged, 1).init.headers).get("idempotency-key"),
  );
});
const acquisition = { state: "available", reason: null };
let apiUrl = "http://admin.test";
const toast = vi.fn();
vi.mock("@/integration-api/runtime/EnvProvider", () => ({ useEnv: () => ({ apiUrl }) }));
vi.mock("../shared/AdminToast", () => ({ useAdminToast: () => toast }));
vi.mock("./ManagedDawarichSetup", () => ({ ManagedDawarichSetup: () => null }));
vi.mock("./ServiceLogsDrawer", () => ({
  ServiceLogsDrawer: () => null,
  ServiceLogsPanel: () => <div>Inline service logs</div>,
}));
const caches: ReturnType<typeof createTestQueryClient>[] = [];
function pending<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}
const schema = {
  type: "object",
  properties: {
    count: { type: "integer", title: "Count" },
    locked: { type: "string", title: "Locked" },
  },
};
const manifest = (id: string) => ({
  id,
  name: id,
  version: "1.0.0",
  quality: "built-in",
  container: { image: "example.invalid/demo", tag: "1", future: { retained: true } },
  provides: [{ capability: "routing", metadata: { future: [true] } }],
  configSchema: schema,
  future: { untouched: [1, false] },
});
const selection = {
  source: "file",
  selectedRoots: ["demo"],
  requestedIds: ["demo"],
  effectiveIds: ["demo", "dependency"],
  warnings: ["Synthetic warning"],
  missingIds: [],
  envVarName: "OPENMAPX_SERVICES",
  envVarValue: null,
  selectionFilePath: "/synthetic/selection.json",
};
function setup(
  handler?: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined,
) {
  let saved = 1;
  const requests: { url: URL; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
    const url = new URL(input);
    requests.push({ url, init });
    const response = handler?.(url, init);
    if (response) return response;
    const path = url.pathname;
    if (path === "/api/admin/services/presets")
      return Response.json({
        presets: [
          {
            id: "routing",
            rootIds: ["demo"],
            effectiveIds: ["demo", "dependency"],
            missingIds: [],
          },
        ],
      });
    if (path.startsWith("/api/admin/jobs/"))
      return Response.json(job({ id: path.split("/").at(-1), status: "running" }));
    if (path.endsWith("/selection")) return Response.json(selection);
    if (path.endsWith("/credentials"))
      return Response.json({
        serviceId: path.split("/").at(-2),
        secretsConfigured: true,
        credentials: [{ key: "TOKEN", title: "Demo token", source: "vault", updatedBy: null }],
      });
    if (path.endsWith("/config")) {
      if (init.method === "POST") {
        saved = JSON.parse(String(init.body)).config.count;
        return Response.json({ ok: true });
      }
      return Response.json({
        schema,
        resolvedConfig: {
          count: { value: saved, source: "database" },
          locked: { value: "host", source: "env" },
        },
        envPrefix: "SERVICE_DEMO_",
      });
    }
    if (path.endsWith("/action")) return Response.json({ ok: true, jobId: "job-1" });
    if (path === "/api/admin/services")
      return Response.json({
        acquisition,
        capabilityInventory: { recognized: ["routing"], unrecognized: [] },
        services: [
          {
            id: "demo",
            name: "Demo",
            version: "1.0.0",
            quality: "built-in",
            provides: ["routing"],
            consumes: [],
            enabled: true,
            isBuiltIn: true,
            actions: availableActions,
            status: "not-running",
            health: "unknown",
            restartCount: null,
            startedAt: null,
            drift: null,
          },
        ],
        summary: { unknown: 0, running: 0, stopped: 1, total: 1 },
      });
    return Response.json({
      acquisition,
      manifest: { ...manifest(path.split("/").at(-1) ?? "missing"), provides: ["routing"] },
      directory: "/synthetic",
      isBuiltIn: true,
      actions: availableActions,
      enabled: true,
      status: "not-running",
      health: "unknown",
      restartCount: null,
      startedAt: null,
      drift: null,
    });
  });
  return requests;
}
function mount(child: React.ReactNode) {
  const qc = createTestQueryClient();
  caches.push(qc);
  const view = (next: React.ReactNode) => (
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider locale="en" messages={en}>
        <AdminJobEffectsProvider>{next}</AdminJobEffectsProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  return { qc, view, ...render(view(child)) };
}
async function config() {
  fireEvent.click(await screen.findByRole("tab", { name: "Configuration" }));
  await waitFor(() => expect(screen.getByRole("spinbutton")).toHaveValue(1));
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "2" } });
}
async function editCredential(value = "synthetic-private") {
  fireEvent.click(await screen.findByRole("button", { name: "Rotate" }));
  fireEvent.change(screen.getByLabelText("Value"), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
}
beforeEach(() => {
  apiUrl = "http://admin.test";
  toast.mockClear();
});
afterEach(() => {
  cleanup();
  for (const qc of caches.splice(0)) qc.clear();
  vi.unstubAllGlobals();
});
describe("service administration visible behavior with the generated SDK", () => {
  it("normalizes structured detail capabilities while retaining the complete raw manifest", async () => {
    setup((url) =>
      url.pathname === "/api/admin/services/demo"
        ? Response.json({
            acquisition,
            manifest: manifest("demo"),
            directory: "/synthetic",
            isBuiltIn: true,
            actions: availableActions,
            enabled: true,
            status: "not-running",
            health: "unknown",
            restartCount: null,
            startedAt: null,
            drift: null,
          })
        : undefined,
    );
    mount(<ServiceDetail id="demo" />);
    expect(await screen.findByText("routing")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Manifest" }));
    const raw = screen.getByText(/"untouched"/).textContent ?? "";
    expect(JSON.parse(raw)).toEqual(manifest("demo"));
  });
  it.each([true, false])(
    "distinguishes saved manual render (%s) from queued credential application",
    async (manual) => {
      setup((_url, init) =>
        init.method === "PUT"
          ? Response.json(manual ? { ok: true, needsRender: true } : { ok: true, jobId: "job-1" })
          : undefined,
      );
      mount(<ServiceCredentials serviceId="demo" />);
      await editCredential();
      await waitFor(() => expect(toast).toHaveBeenCalled());
      expect(nth(toast.mock.calls, 0)[0]).toMatch(manual ? /Saved.*Render/ : /queued/i);
    },
  );
  it.each(["success", "error"] as const)(
    "fences credential dialog replacement on deferred %s",
    async (outcome) => {
      const deferred = pending<Response>();
      setup((_url, init) => (init.method === "PUT" ? deferred.promise : undefined));
      mount(<ServiceCredentials serviceId="demo" />);
      await editCredential();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      fireEvent.click(await screen.findByRole("button", { name: "Rotate" }));
      fireEvent.change(screen.getByLabelText("Value"), { target: { value: "replacement-input" } });
      expect(screen.getByRole("button", { name: "Save" })).not.toBeDisabled();
      await act(async () =>
        deferred.resolve(
          outcome === "success"
            ? Response.json({ ok: true, needsRender: true })
            : Response.json({ error: "Rejected" }, { status: 400 }),
        ),
      );
      expect(screen.getByLabelText("Value")).toHaveValue("replacement-input");
      expect(toast).not.toHaveBeenCalled();
    },
  );
  it.each(
    (["service", "origin", "unmount"] as const).flatMap((replacement) =>
      ["success", "error"].map((outcome) => [replacement, outcome] as const),
    ),
  )("fences credential %s replacement on deferred %s", async (replacement, outcome) => {
    const deferred = pending<Response>();
    setup((_url, init) => (init.method === "PUT" ? deferred.promise : undefined));
    const { view, rerender, unmount } = mount(<ServiceCredentials serviceId="demo" />);
    await editCredential();
    if (replacement === "unmount") unmount();
    else {
      if (replacement === "origin") apiUrl = "http://second.test";
      rerender(
        view(<ServiceCredentials serviceId={replacement === "service" ? "next" : "demo"} />),
      );
    }
    await act(async () =>
      deferred.resolve(
        outcome === "success"
          ? Response.json({ ok: true, jobId: "job-1" })
          : Response.json({ error: "Old credential error" }, { status: 400 }),
      ),
    );
    expect(toast).not.toHaveBeenCalled();
    if (replacement !== "unmount") expect(screen.queryByLabelText("Value")).not.toBeInTheDocument();
  });
  it("shows config errors arrays, keeps env locks and prevents start after failed save", async () => {
    const requests = setup((url, init) =>
      url.pathname.endsWith("/config") && init.method === "POST"
        ? Response.json(
            {
              error: "Invalid configuration",
              errors: ["Count is invalid", "Choose another value"],
            },
            { status: 400 },
          )
        : undefined,
    );
    mount(<ServiceDetail id="demo" />);
    await config();
    expect(screen.getByDisplayValue("host")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Save & apply" }));
    expect(await screen.findByText("Count is invalid; Choose another value")).toBeInTheDocument();
    expect(requests.filter((r) => r.url.pathname.endsWith("/action"))).toHaveLength(0);
  });
  it("keeps saved configuration after start failure and labels accepted start as queued", async () => {
    let failStart = true;
    setup((url, init) =>
      url.pathname.endsWith("/action") && init.method === "POST" && failStart
        ? Response.json({ error: "Start denied; saved configuration retained" }, { status: 400 })
        : undefined,
    );
    const { qc } = mount(<ServiceDetail id="demo" />);
    await config();
    fireEvent.click(screen.getByRole("button", { name: "Save & apply" }));
    expect(
      await screen.findByText(/Configuration saved.*application was not started/),
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("spinbutton")).toHaveValue(2));
    expect(qc.getQueryData(["admin", "services", apiUrl, "config", "demo"])).toMatchObject({
      resolvedConfig: { count: { value: 2 } },
    });
    failStart = false;
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save & apply" }));
    expect(await screen.findByText(/Configuration saved.*queued/i)).toBeInTheDocument();
    expect(screen.queryByText("Configuration saved and applied.")).not.toBeInTheDocument();
  });
  it.each(
    (["service", "origin", "tab", "unmount"] as const).flatMap((replacement) =>
      ["success", "error"].map((outcome) => [replacement, outcome] as const),
    ),
  )(
    "does not start or update replacement config after %s disposal and deferred %s",
    async (replacement, outcome) => {
      const deferred = pending<Response>();
      const requests = setup((url, init) =>
        url.pathname.endsWith("/config") && init.method === "POST" ? deferred.promise : undefined,
      );
      const { view, rerender, unmount } = mount(<ServiceDetail id="demo" />);
      await config();
      fireEvent.click(screen.getByRole("button", { name: "Save & apply" }));
      await waitFor(() => expect(requests.some((r) => r.init.method === "POST")).toBe(true));
      if (replacement === "unmount") unmount();
      else if (replacement === "tab")
        fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
      else {
        if (replacement === "origin") apiUrl = "http://second.test";
        rerender(view(<ServiceDetail id={replacement === "service" ? "next" : "demo"} />));
      }
      await act(async () =>
        deferred.resolve(
          outcome === "success"
            ? Response.json({ ok: true })
            : Response.json(
                { error: "Invalid configuration", errors: ["Old config error"] },
                { status: 400 },
              ),
        ),
      );
      expect(requests.filter((r) => r.url.pathname.endsWith("/action"))).toHaveLength(
        replacement === "tab" && outcome === "success" ? 1 : 0,
      );
      expect(screen.queryByText(/Configuration saved/)).not.toBeInTheDocument();
    },
  );
  it("preserves complete selection diagnostics and source lock without reinterpreting summary capabilities", async () => {
    setup((url) =>
      url.pathname.endsWith("/selection")
        ? Response.json({ ...selection, source: "env", envVarValue: "demo" })
        : undefined,
    );
    mount(<ServiceSelectionEditor />);
    expect(await screen.findByText("Requested: 1")).toBeInTheDocument();
    expect(screen.getByText("Effective: 2")).toBeInTheDocument();
    expect(screen.getByText("Synthetic warning")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Selection" })).toBeDisabled();
  });
  it("fences a catalog health completion toast after origin replacement", async () => {
    const deferred = pending<Response>();
    setup((url) => (url.pathname.endsWith("/check") ? deferred.promise : undefined));
    const { view, rerender } = mount(<ServiceCatalog />);
    fireEvent.click(await screen.findByRole("button", { name: "Run Service Check" }));
    await act(async () => {});
    apiUrl = "http://second.test";
    rerender(view(<ServiceCatalog />));
    await act(async () =>
      deferred.resolve(
        Response.json({ acquisition, statuses: [], checkedAt: "2026-10-21T12:00:00.000Z" }),
      ),
    );
    expect(toast).not.toHaveBeenCalled();
  });
  it("refreshes credentials independently after two actual hook jobs finish, including failure", async () => {
    let revision = 0;
    let accepted = 0;
    setup((url, init) => {
      if (init.method === "PUT" || init.method === "DELETE")
        return Response.json({ ok: true, jobId: `job-${++accepted}` });
      if (url.pathname.endsWith("/credentials"))
        return Response.json({
          serviceId: "demo",
          secretsConfigured: true,
          credentials: [
            {
              key: "TOKEN",
              title: "Demo token",
              source: revision === 2 ? "missing" : "vault",
              updatedAt: "2026-10-21T12:00:00.000Z",
              updatedBy: `Revision ${revision}`,
            },
          ],
        });
      if (url.pathname.startsWith("/api/admin/jobs/")) {
        const id = url.pathname.split("/").at(-1) ?? "missing";
        return Response.json(
          job({
            id,
            status:
              id === "job-1" && revision >= 1
                ? "succeeded"
                : id === "job-2" && revision === 2
                  ? "failed"
                  : "cancel_pending",
          }),
        );
      }
      return undefined;
    });
    const { qc } = mount(<ServiceCredentials serviceId="demo" />);
    await editCredential();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    expect(screen.getByText(/by Revision 0/)).toBeInTheDocument();
    revision = 1;
    await act(() =>
      qc.invalidateQueries({
        queryKey: ["admin", "jobs", "detail", apiUrl, "application", "job-1"],
      }),
    );
    expect(await screen.findByText(/by Revision 1/)).toBeInTheDocument();
    revision = 2;
    await act(() =>
      qc.invalidateQueries({
        queryKey: ["admin", "jobs", "detail", apiUrl, "application", "job-2"],
      }),
    );
    expect(await screen.findByText("Not set")).toBeInTheDocument();
    expect(screen.getByText(/by Revision 2/)).toBeInTheDocument();
  });
  it.each([
    "service-success",
    "service-error",
    "origin-success",
    "origin-error",
    "unmount-success",
    "unmount-error",
  ] as const)("fences lifecycle completion for %s", async (replacement) => {
    const deferred = pending<Response>();
    const requests = setup((url) =>
      url.pathname.endsWith("/action") ? deferred.promise : undefined,
    );
    const { view, rerender, unmount } = mount(<ServiceDetail id="demo" />);
    fireEvent.click(await screen.findByRole("button", { name: "Start" }));
    await waitFor(() => expect(requests.some((r) => r.init.method === "POST")).toBe(true));
    if (replacement.startsWith("unmount")) unmount();
    else {
      if (replacement.startsWith("origin")) apiUrl = "http://second.test";
      rerender(view(<ServiceDetail id={replacement.startsWith("service") ? "next" : "demo"} />));
    }
    await act(async () =>
      deferred.resolve(
        replacement.endsWith("error")
          ? Response.json({ error: "Old action error" }, { status: 400 })
          : Response.json({ ok: true, jobId: "job-1" }),
      ),
    );
    expect(toast).not.toHaveBeenCalled();
  });
  it.each(["success", "error"] as const)(
    "fences old config %s after form schema replacement without changing the new input",
    async (outcome) => {
      const deferred = pending<Response>();
      let replaced = false;
      const requests = setup((url, init) => {
        if (url.pathname.endsWith("/config") && init.method === "POST") return deferred.promise;
        if (url.pathname.endsWith("/config") && replaced && outcome === "success")
          return Response.json({
            schema,
            resolvedConfig: {
              count: { value: 2, source: "database" },
              locked: { value: "host", source: "env" },
            },
            envPrefix: "SERVICE_REPLACEMENT_",
          });
        if (url.pathname === "/api/admin/services/demo" && replaced)
          return Response.json({
            acquisition,
            manifest: {
              ...manifest("demo"),
              provides: ["routing"],
              configSchema: {
                ...schema,
                properties: {
                  ...schema.properties,
                  extra: { type: "string", title: "Replacement field" },
                },
              },
            },
            directory: "/synthetic",
            enabled: true,
            isBuiltIn: true,
            actions: availableActions,
            status: "not-running",
            health: "unknown",
            restartCount: null,
            startedAt: null,
            drift: null,
          });
        return undefined;
      });
      const { qc } = mount(<ServiceDetail id="demo" />);
      await config();
      fireEvent.click(screen.getByRole("button", { name: "Save & apply" }));
      replaced = true;
      await act(() =>
        qc.invalidateQueries({ queryKey: ["admin", "services", apiUrl, "detail", "demo"] }),
      );
      await screen.findByText("Replacement field");
      fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "8" } });
      await act(async () =>
        deferred.resolve(
          outcome === "error"
            ? Response.json(
                { error: "Invalid configuration", errors: ["Old form error"] },
                { status: 400 },
              )
            : Response.json({ ok: true }),
        ),
      );
      if (outcome === "success") await screen.findByText(/SERVICE_REPLACEMENT_/);
      expect(screen.getByRole("spinbutton")).toHaveValue(8);
      expect(requests.filter((r) => r.url.pathname.endsWith("/action"))).toHaveLength(0);
      expect(screen.queryByText("Old form error")).not.toBeInTheDocument();
      expect(screen.queryByText(/Configuration saved/)).not.toBeInTheDocument();
    },
  );

  it("uses normalized list capabilities in the existing integration binding picker", async () => {
    let bound = false;
    const requests = setup((url, init) => {
      if (url.pathname === "/api/admin/integrations/demo/bindings")
        return Response.json({
          bindings: bound ? [{ capability: "routing", serviceId: "demo" }] : [],
          revision: "a".repeat(64),
          desiredRevision: "a".repeat(64),
          runtime: bound
            ? {
                generationId: "11111111-1111-4111-8111-111111111111",
                bindings: { routing: "demo" },
                configRevision: "a".repeat(64),
              }
            : null,
          lastApplication: null,
        });
      if (
        url.pathname === "/api/admin/integrations/demo/bindings/routing" &&
        init.method === "POST"
      ) {
        bound = true;
        return Response.json({
          operationId: "binding-test",
          integrationId: "demo",
          desiredRevision: "a".repeat(64),
          database: "retained",
          runtime: "applied",
          runtimeGenerationId: "11111111-1111-4111-8111-111111111111",
        });
      }
      return undefined;
    });
    mount(<RequiredServicesPanel integrationId="demo" requires={[{ capability: "routing" }]} />);
    await waitFor(() =>
      expect(
        screen.queryByText("No installed services provide this capability"),
      ).not.toBeInTheDocument(),
    );
    fireEvent.mouseDown(screen.getByRole("combobox"));
    fireEvent.click(await screen.findByRole("option", { name: "Demo (demo)" }));
    await waitFor(() => expect(bound).toBe(true));
    expect(JSON.parse(String(requests.find((r) => r.init.method === "POST")?.init.body))).toEqual({
      serviceId: "demo",
      expectedServiceId: null,
      expectedRevision: "a".repeat(64),
    });
    expect(await screen.findByText("Demo (demo)")).toBeInTheDocument();
  });
  it("queues selected lifecycle and explicit all-build jobs, then refreshes catalog state independently", async () => {
    let accepted = 0;
    let revision = 1;
    const requests = setup((url, init) => {
      if (url.pathname.endsWith("/bulk-action"))
        return Response.json({ ok: true, jobId: `job-${++accepted}` });
      if (url.pathname.startsWith("/api/admin/jobs/")) {
        const id = url.pathname.split("/").at(-1) ?? "missing";
        return Response.json(
          job({
            id,
            status:
              id === "job-1" && revision >= 2
                ? "succeeded"
                : id === "job-2" && revision === 3
                  ? "cancelled"
                  : "cancel_pending",
          }),
        );
      }
      if (url.pathname === "/api/admin/services" && init.method === "GET")
        return Response.json({
          acquisition,
          capabilityInventory: { recognized: ["routing"], unrecognized: [] },
          services: [
            {
              id: "demo",
              name: "Demo",
              version: `${revision}.0.0`,
              quality: "built-in",
              provides: ["routing"],
              consumes: [],
              enabled: true,
              isBuiltIn: true,
              actions: availableActions,
              status: revision === 2 ? "running" : "not-running",
              health: revision === 2 ? "none" : "unknown",
              restartCount: null,
              startedAt: null,
              drift: null,
            },
          ],
          summary: {
            unknown: 0,
            running: revision === 2 ? 1 : 0,
            stopped: revision === 2 ? 0 : 1,
            total: 1,
          },
        });
      return undefined;
    });
    const { qc } = mount(<ServiceCatalog />);
    await screen.findByText("Demo");
    fireEvent.click(screen.getByRole("checkbox", { name: "Select visible services" }));
    fireEvent.click(screen.getByRole("button", { name: "Start Selected" }));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Build All" }));
    expect(requests.filter((r) => r.url.pathname.endsWith("/bulk-action"))).toHaveLength(1);
    fireEvent.click(await screen.findByRole("button", { name: "Build reviewed targets" }));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    const bodies = requests
      .filter((r) => r.url.pathname.endsWith("/bulk-action"))
      .map((r) => JSON.parse(String(r.init.body)));
    expect(bodies).toEqual([
      { action: "start", serviceIds: ["demo"] },
      { action: "build", serviceIds: ["demo"], continueOnError: true },
    ]);
    expect(screen.getByText(/1 total · 0 running · 1 stopped/)).toBeInTheDocument();
    revision = 2;
    await act(() =>
      qc.invalidateQueries({
        queryKey: ["admin", "jobs", "detail", apiUrl, "application", "job-1"],
      }),
    );
    expect(await screen.findByText(/1 total · 1 running · 0 stopped/)).toBeInTheDocument();
    revision = 3;
    await act(() =>
      qc.invalidateQueries({
        queryKey: ["admin", "jobs", "detail", apiUrl, "application", "job-2"],
      }),
    );
    expect(await screen.findByText("3.0.0")).toBeInTheDocument();
    expect(screen.getByText(/1 total · 0 running · 1 stopped/)).toBeInTheDocument();
  });
  it("saves deliberate empty selection and refreshes its full server summary", async () => {
    let cleared = false;
    const requests = setup((url, init) => {
      if (!url.pathname.endsWith("/selection")) return undefined;
      const summary = {
        ...selection,
        selectedRoots: [],
        requestedIds: [],
        effectiveIds: [],
        warnings: ["Saved selection warning"],
      };
      if (init.method === "PUT") {
        cleared = true;
        return Response.json({ ok: true, revisionId: "synthetic-revision", summary });
      }
      return Response.json(cleared ? summary : selection);
    });
    mount(<ServiceSelectionEditor />);
    await screen.findByDisplayValue("demo");
    fireEvent.change(screen.getByLabelText("Selected root service IDs"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Selection" }));
    expect(await screen.findByText("Saved selection warning")).toBeInTheDocument();
    expect(screen.getByText("Effective: 0")).toBeInTheDocument();
    expect(requests.find((r) => r.init.method === "PUT")?.init.body).toBe(
      JSON.stringify({ selectedRoots: [] }),
    );
  });
});

it("uses capabilities for deselected running service cleanup", async () => {
  setup((url) =>
    url.pathname === "/api/admin/services/demo"
      ? Response.json({
          manifest: manifest("demo"),
          directory: "/synthetic",
          isBuiltIn: true,
          enabled: false,
          status: "running",
          health: "none",
          restartCount: null,
          startedAt: null,
          drift: null,
          acquisition,
          actions: {
            ...availableActions,
            start: { available: false, execution: "direct", reason: "disabled", workflow: null },
            apply: { available: false, execution: "direct", reason: "disabled", workflow: null },
          },
        })
      : undefined,
  );
  mount(<ServiceDetail id="demo" />);
  expect(await screen.findByRole("button", { name: "Apply changes" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "More actions" }));
  expect(screen.getByRole("menuitem", { name: "Stop" })).not.toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(screen.getByRole("menuitem", { name: "Logs" })).not.toHaveAttribute(
    "aria-disabled",
    "true",
  );
});
it("disables unavailable controls and keeps outage guidance visible", async () => {
  const actions = Object.fromEntries(
    SERVICE_ACTIONS.map((action) => [
      action,
      { available: false, execution: "direct", reason: "unavailable", workflow: null },
    ]),
  );
  setup((url) =>
    url.pathname === "/api/admin/services/demo"
      ? Response.json({
          manifest: manifest("demo"),
          directory: "/synthetic",
          isBuiltIn: true,
          enabled: true,
          status: "unknown",
          health: "unknown",
          restartCount: null,
          startedAt: null,
          drift: null,
          acquisition: { state: "unavailable", reason: "ops_unavailable" },
          actions,
        })
      : undefined,
  );
  mount(<ServiceDetail id="demo" />);
  fireEvent.click(await screen.findByRole("button", { name: "More actions" }));
  expect(screen.getByRole("menuitem", { name: /Restart/ })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(screen.getByRole("menuitem", { name: /Logs/ })).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByText(/Operations agent is unavailable/)).toBeInTheDocument();
});

it("disables a mixed bulk action and lists ineligible IDs", async () => {
  const core = {
    ...availableActions,
    restart: { available: true, execution: "workflow", reason: null, workflow: "core-restart" },
  };
  setup((url) =>
    url.pathname === "/api/admin/services"
      ? Response.json({
          acquisition,
          capabilityInventory: { recognized: ["routing"], unrecognized: [] },
          services: [
            {
              id: "demo",
              name: "Demo",
              version: "1",
              quality: "built-in",
              provides: [],
              consumes: [],
              enabled: true,
              isBuiltIn: true,
              status: "running",
              health: "none",
              restartCount: null,
              startedAt: null,
              drift: null,
              actions: availableActions,
            },
            {
              id: "api",
              name: "API",
              version: "1",
              quality: "built-in",
              provides: [],
              consumes: [],
              enabled: true,
              isBuiltIn: true,
              status: "running",
              health: "none",
              restartCount: null,
              startedAt: null,
              drift: null,
              actions: core,
            },
          ],
          summary: { running: 2, stopped: 0, unknown: 0, total: 2 },
        })
      : undefined,
  );
  mount(<ServiceCatalog />);
  await screen.findByRole("link", { name: "Demo" });
  fireEvent.click(screen.getByRole("checkbox", { name: "Select visible services" }));
  await chooseAction("Restart Selected");
  const button = screen.getByRole("button", { name: "Restart Selected" });
  expect(button).toBeDisabled();
  expect(button).toHaveAttribute("title", expect.stringMatching(/\bapi\b/));
  expect(button).toHaveAttribute("title", expect.stringMatching(/core Restart/));
});

function catalogWith(services: { id: string; actions: Record<string, unknown> }[]) {
  return setup((url, init) =>
    url.pathname === "/api/admin/services"
      ? Response.json({
          acquisition,
          capabilityInventory: { recognized: [], unrecognized: [] },
          services: services.map(({ id, actions }) => ({
            id,
            name: id,
            version: "1",
            quality: "built-in",
            provides: [],
            consumes: [],
            enabled: true,
            isBuiltIn: true,
            status: "running",
            health: "none",
            restartCount: null,
            startedAt: null,
            drift: null,
            actions,
          })),
          summary: { running: services.length, stopped: 0, unknown: 0, total: services.length },
        })
      : url.pathname.endsWith("/bulk-action") && init.method === "POST"
        ? Response.json({ ok: true, jobId: "job-1" })
        : undefined,
  );
}
const notBuildable = {
  ...availableActions,
  build: { available: false, execution: "direct", reason: "not_buildable", workflow: null },
};

it("builds the buildable selection and points MOTIS at transit sync", async () => {
  const requests = catalogWith([
    { id: "motis", actions: notBuildable },
    { id: "pelias", actions: availableActions },
  ]);
  mount(<ServiceCatalog />);
  await screen.findByRole("link", { name: "pelias" });
  fireEvent.click(screen.getByRole("checkbox", { name: "Select visible services" }));
  await chooseAction("Build Selected");
  expect(screen.getByRole("link", { name: "transit sync" })).toHaveAttribute(
    "href",
    "/admin/data/transit?tab=sources",
  );
  expect(screen.getByRole("status")).toHaveTextContent("Targets: pelias.");
  const button = screen.getByRole("button", { name: "Build Selected" });
  expect(button).not.toBeDisabled();
  fireEvent.click(button);
  await waitFor(() =>
    expect(requests.some((request) => request.url.pathname.endsWith("/bulk-action"))).toBe(true),
  );
  const request = requests.find((entry) => entry.url.pathname.endsWith("/bulk-action"));
  expect(JSON.parse(String(request?.init.body))).toEqual({
    action: "build",
    serviceIds: ["pelias"],
    continueOnError: true,
  });
});

it("keeps Build disabled when only MOTIS is selected", async () => {
  catalogWith([{ id: "motis", actions: notBuildable }]);
  mount(<ServiceCatalog />);
  await screen.findByRole("link", { name: "motis" });
  fireEvent.click(screen.getByRole("checkbox", { name: "Select visible services" }));
  await chooseAction("Build Selected");
  expect(screen.getByRole("button", { name: "Build Selected" })).toBeDisabled();
  expect(screen.getByRole("link", { name: "transit sync" })).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent(
    "None of the selected services has anything to build.",
  );
});

it("names other services with nothing to build and blocks a refused build without core Restart", async () => {
  catalogWith([
    { id: "redis", actions: notBuildable },
    {
      id: "api",
      actions: {
        ...availableActions,
        build: { available: false, execution: "direct", reason: "control_plane", workflow: null },
      },
    },
  ]);
  mount(<ServiceCatalog />);
  await screen.findByRole("link", { name: "redis" });
  fireEvent.click(screen.getByRole("checkbox", { name: "Select visible services" }));
  await chooseAction("Build Selected");
  expect(screen.getByText("Skipped, nothing to build: redis.")).toBeVisible();
  expect(screen.queryByRole("link", { name: "transit sync" })).toBeNull();
  const button = screen.getByRole("button", { name: "Build Selected" });
  expect(button).toBeDisabled();
  expect(button).toHaveAttribute("title", "Unavailable for: api.");
});

it("selects server-defined preset roots for actions without persisting selection", async () => {
  const requests = setup();
  mount(<ServiceCatalog />);
  await screen.findByRole("link", { name: "Demo" });
  fireEvent.mouseDown(screen.getByRole("combobox", { name: "Preset (actions only)" }));
  fireEvent.click(await screen.findByRole("option", { name: /routing \(demo\)/ }));
  expect(screen.getByRole("checkbox", { name: "Select demo" })).toBeChecked();
  expect(
    requests.some(
      (request) => request.url.pathname.endsWith("/selection") && request.init.method === "POST",
    ),
  ).toBe(false);
});
it("filters enabled state and exact capabilities while exposing custom vocabulary", async () => {
  setup((url) =>
    url.pathname === "/api/admin/services"
      ? Response.json({
          acquisition,
          capabilityInventory: {
            recognized: ["routing", "routing-engine"],
            unrecognized: [{ capability: "vendor/custom", serviceIds: ["other"] }],
          },
          services: [
            {
              id: "demo",
              name: "Demo",
              version: "1",
              quality: "built-in",
              provides: ["routing-engine"],
              consumes: [],
              enabled: true,
              isBuiltIn: true,
              actions: availableActions,
              status: "running",
              health: "none",
              restartCount: null,
              startedAt: null,
              drift: null,
            },
            {
              id: "other",
              name: "Other",
              version: "1",
              quality: "built-in",
              provides: ["routing", "vendor/custom"],
              consumes: [],
              enabled: false,
              isBuiltIn: true,
              actions: availableActions,
              status: "not-running",
              health: "unknown",
              restartCount: null,
              startedAt: null,
              drift: null,
            },
          ],
          summary: { running: 1, stopped: 1, unknown: 0, total: 2 },
        })
      : undefined,
  );
  mount(<ServiceCatalog />);
  await screen.findByRole("link", { name: "Demo" });
  fireEvent.mouseDown(screen.getByRole("combobox", { name: "Exact capability" }));
  fireEvent.click(await screen.findByRole("option", { name: "routing" }));
  expect(screen.queryByRole("link", { name: "Demo" })).toBeNull();
  expect(screen.getByRole("link", { name: "Other" })).toBeInTheDocument();
  fireEvent.mouseDown(screen.getByRole("combobox", { name: "Enabled state" }));
  fireEvent.click(await screen.findByRole("option", { name: "Enabled" }));
  expect(screen.queryByRole("link", { name: "Other" })).toBeNull();
  expect(screen.getByText("Unrecognized capability vocabulary (1)")).toBeInTheDocument();
});
it("removes only an explicit root through the existing selection producer", async () => {
  const requests = setup((url, init) =>
    url.pathname.endsWith("/selection") && init.method === "PUT"
      ? Response.json({
          ok: true,
          revisionId: "synthetic-revision",
          summary: { ...selection, selectedRoots: [], requestedIds: [], effectiveIds: [] },
        })
      : undefined,
  );
  mount(<ServiceSelectionEditor />);
  fireEvent.click(await screen.findByRole("button", { name: "Services and root controls" }));
  await screen.findByRole("link", { name: "Demo" });
  fireEvent.click(screen.getByRole("button", { name: "Remove demo root" }));
  await waitFor(() =>
    expect(
      requests.some(
        (request) => request.url.pathname.endsWith("/selection") && request.init.method === "PUT",
      ),
    ).toBe(true),
  );
  expect(
    JSON.parse(
      String(
        requests.find(
          (request) => request.url.pathname.endsWith("/selection") && request.init.method === "PUT",
        )?.init.body,
      ),
    ),
  ).toEqual({ selectedRoots: [] });
  await waitFor(() => expect(toast).toHaveBeenCalledWith("Service selection saved"));
});

it("sends update dependency options and build options only on their corresponding action", async () => {
  const requests = setup((url, init) =>
    url.pathname === "/api/admin/services"
      ? Response.json({
          acquisition,
          capabilityInventory: { recognized: [], unrecognized: [] },
          services: [
            {
              id: "osrm",
              name: "OSRM",
              version: "1",
              quality: "built-in",
              provides: [],
              consumes: [],
              enabled: true,
              isBuiltIn: true,
              actions: availableActions,
              status: "not-running",
              health: "unknown",
              restartCount: null,
              startedAt: null,
              drift: null,
            },
          ],
          summary: { running: 0, stopped: 1, unknown: 0, total: 1 },
        })
      : url.pathname.endsWith("/bulk-action") && init.method === "POST"
        ? Response.json({ ok: true, jobId: "job-1" })
        : undefined,
  );
  mount(<ServiceCatalog />);
  await screen.findByRole("link", { name: "OSRM" });
  fireEvent.click(screen.getByRole("checkbox", { name: "Select osrm" }));
  await chooseAction("Update selected");
  fireEvent.click(screen.getByRole("checkbox", { name: "Update without starting dependencies" }));
  fireEvent.click(screen.getByRole("button", { name: "Update selected" }));
  await waitFor(() =>
    expect(
      requests.filter((request) => request.url.pathname.endsWith("/bulk-action")),
    ).toHaveLength(1),
  );
  await chooseAction("Build Selected");
  expect(screen.queryByRole("checkbox", { name: /MOTIS/ })).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: "Continue on build errors" }));
  fireEvent.click(screen.getByRole("button", { name: "Build Selected" }));
  await waitFor(() =>
    expect(
      requests.filter((request) => request.url.pathname.endsWith("/bulk-action")),
    ).toHaveLength(2),
  );
  expect(
    requests
      .filter((request) => request.url.pathname.endsWith("/bulk-action"))
      .map((request) => JSON.parse(String(request.init.body))),
  ).toEqual([
    { action: "update", serviceIds: ["osrm"], noDeps: true },
    { action: "build", serviceIds: ["osrm"], continueOnError: false },
  ]);
});

it.each(["file", "env"])(
  "preserves required dependencies and %s-owned root selection",
  async (source) => {
    const requests = setup((url, init) => {
      if (url.pathname.endsWith("/selection"))
        return Response.json(
          init.method === "PUT"
            ? { ok: true, revisionId: "synthetic", summary: selection }
            : { ...selection, source },
        );
      if (url.pathname === "/api/admin/services")
        return Response.json({
          acquisition,
          capabilityInventory: { recognized: [], unrecognized: [] },
          services: [
            {
              id: "demo",
              name: "Demo",
              version: "1",
              quality: "built-in",
              provides: [],
              consumes: [],
              enabled: true,
              isBuiltIn: true,
              actions: availableActions,
              status: "running",
              health: "none",
              restartCount: null,
              startedAt: null,
              drift: null,
            },
            {
              id: "dependency",
              name: "Dependency",
              version: "1",
              quality: "built-in",
              provides: [],
              consumes: [],
              enabled: true,
              isBuiltIn: true,
              actions: availableActions,
              status: "running",
              health: "none",
              restartCount: null,
              startedAt: null,
              drift: null,
            },
            {
              id: "valhalla",
              name: "Valhalla",
              version: "1",
              quality: "built-in",
              provides: [],
              consumes: [],
              enabled: false,
              isBuiltIn: true,
              actions: availableActions,
              status: "not-running",
              health: "unknown",
              restartCount: null,
              startedAt: null,
              drift: null,
            },
          ],
          summary: { running: 2, stopped: 1, unknown: 0, total: 3 },
        });
      return undefined;
    });
    mount(<ServiceSelectionEditor />);
    fireEvent.click(await screen.findByRole("button", { name: "Services and root controls" }));
    await screen.findByRole("link", { name: "Dependency" });
    expect(screen.getByRole("button", { name: "Required dependency" })).toBeDisabled();
    const enable = screen.getByRole("button", { name: "Enable valhalla" });
    if (source === "env") {
      expect(enable).toBeDisabled();
      expect(screen.getByRole("button", { name: "Remove demo root" })).toBeDisabled();
    } else {
      fireEvent.click(enable);
      await waitFor(() =>
        expect(requests.some((request) => request.init.method === "PUT")).toBe(true),
      );
      expect(
        JSON.parse(String(requests.find((request) => request.init.method === "PUT")?.init.body)),
      ).toEqual({ selectedRoots: ["demo", "valhalla"] });
    }
  },
);

it("applies the saved service configuration without posting another save and links its exact job", async () => {
  const requests = setup();
  mount(<ServiceDetail id="demo" />);
  await config();
  fireEvent.click(screen.getByRole("button", { name: /^Save \(/ }));
  await screen.findByText(/Configuration saved\./);
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Start" }).length).toBe(2));
  fireEvent.click(nth(screen.getAllByRole("button", { name: "Start" }), 1));
  expect(await screen.findByRole("link", { name: "View job" })).toHaveAttribute(
    "href",
    "/admin/activity?tab=jobs&job=job-1&jobSource=application",
  );
  expect(
    requests.filter(
      (request) => request.url.pathname.endsWith("/config") && request.init.method === "POST",
    ),
  ).toHaveLength(1);
  expect(
    requests.filter(
      (request) => request.url.pathname.endsWith("/action") && request.init.method === "POST",
    ),
  ).toHaveLength(1);
});
it("retains ordinary service fields through Credentials tab disposal", async () => {
  setup();
  mount(
    <AdminDraftProvider>
      <ServiceDetail id="demo" />
    </AdminDraftProvider>,
  );
  await config();
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "9" } });
  fireEvent.click(screen.getByRole("tab", { name: "Credentials" }));
  await screen.findByText("Demo token");
  fireEvent.click(screen.getByRole("tab", { name: "Configuration" }));
  expect(await screen.findByRole("spinbutton")).toHaveValue(9);
});

it("starts a new apply intent after another successful configuration save", async () => {
  let attempt = 0;
  const keys: string[] = [];
  setup((url, init) => {
    if (url.pathname.endsWith("/action") && init.method === "POST") {
      keys.push(new Headers(init.headers).get("idempotency-key") ?? "");
      return ++attempt === 1
        ? Response.json({ error: "Temporarily unavailable" }, { status: 503 })
        : Response.json({ ok: true, jobId: "job-1" });
    }
    return undefined;
  });
  mount(<ServiceDetail id="demo" />);
  await config();
  fireEvent.click(screen.getByRole("button", { name: "Save & apply" }));
  await screen.findByText(/application could not be confirmed/);
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "3" } });
  fireEvent.click(screen.getByRole("button", { name: "Save & apply" }));
  await screen.findByText(/Service apply queued/);
  expect(keys).toHaveLength(2);
  expect(keys[0]).not.toBe(keys[1]);
});

it("reviews and submits captured Build All targets in the established build order", async () => {
  const ids = ["tileserver", "otp", "osrm"];
  const requests = setup((url) =>
    url.pathname === "/api/admin/services"
      ? Response.json({
          acquisition,
          services: ids.map((id) => ({
            id,
            name: id,
            version: "1",
            quality: "built-in",
            enabled: true,
            isBuiltIn: true,
            status: "not-running",
            health: "unknown",
            restartCount: null,
            startedAt: null,
            drift: null,
            actions: availableActions,
            provides: [],
            consumes: [],
          })),
          capabilityInventory: { recognized: [], unrecognized: [] },
          summary: { running: 0, stopped: 3, unknown: 0, total: 3 },
        })
      : undefined,
  );
  mount(<ServiceCatalog />);
  await screen.findByRole("link", { name: "tileserver" });
  fireEvent.click(screen.getByRole("button", { name: "Build All" }));
  fireEvent.click(await screen.findByRole("button", { name: "Build reviewed targets" }));
  await waitFor(() =>
    expect(requests.some((r) => r.url.pathname.endsWith("/bulk-action"))).toBe(true),
  );
  expect(
    JSON.parse(String(requests.find((r) => r.url.pathname.endsWith("/bulk-action"))?.init.body))
      .serviceIds,
  ).toEqual(["osrm", "otp", "tileserver"]);
});
