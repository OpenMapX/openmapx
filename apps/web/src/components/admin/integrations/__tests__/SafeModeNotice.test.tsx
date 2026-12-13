// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, createTestQueryClient, render, screen, waitFor, within } from "@/test";
import { AdminToastProvider } from "../../shared/AdminToast";
import { SafeModeNotice } from "../SafeModeNotice";
import { summary } from "./fixtures";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));

type State = {
  active: boolean;
  reason: "env" | "operator" | "automatic" | null;
  integrationId: string | null;
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

let writes: string[] = [];

function serve(state: State) {
  writes = [];
  vi.stubGlobal("fetch", async (input: string | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = (typeof input === "string" ? init?.method : input.method) ?? "GET";
    if (method !== "GET") writes.push(url.pathname);
    if (url.pathname === "/api/admin/safe-mode") return Response.json(state);
    if (url.pathname === "/api/admin/integrations")
      return Response.json([
        {
          ...summary,
          id: "acme-places",
          name: "Acme Places",
          isBuiltIn: false,
          quality: "community",
          enabled: false,
          status: "safe-mode",
          loadState: "safe-mode",
        },
      ]);
    return Response.json({ error: "Not found" }, { status: 404 });
  });
}

function mount() {
  const client = createTestQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  render(
    <QueryClientProvider client={client}>
      <AdminToastProvider>
        <SafeModeNotice />
      </AdminToastProvider>
    </QueryClientProvider>,
  );
}

it("shows nothing while safe mode is off", async () => {
  serve({ active: false, reason: null, integrationId: null });
  mount();
  await waitFor(() => expect(screen.queryByText("Safe mode is on")).not.toBeInTheDocument());
  expect(screen.queryByRole("button", { name: "Leave safe mode" })).not.toBeInTheDocument();
});

function expectHostRecovery(notice: HTMLElement) {
  expect(within(notice).queryByRole("button")).not.toBeInTheDocument();
  expect(within(notice).getByText("openmapx control safe-mode off").tagName).toBe("CODE");
  expect(notice).toHaveTextContent("host operator");
  expect(writes).toEqual([]);
}

it("leaves recovery to the host operator", async () => {
  serve({ active: true, reason: "operator", integrationId: null });
  mount();
  const notice = await screen.findByRole("region", { name: "Safe mode is on" });
  expect(notice).toHaveTextContent("An operator turned safe mode on.");
  expectHostRecovery(notice);
});

it("names the integration automatic safe mode blames", async () => {
  serve({ active: true, reason: "automatic", integrationId: "acme-places" });
  mount();

  const notice = await screen.findByRole("region", { name: "Safe mode is on" });
  await waitFor(() =>
    expect(notice).toHaveTextContent(
      "The API stopped three times within ten minutes while Acme Places was loading or running, so it started in safe mode.",
    ),
  );
  expect(notice).toHaveTextContent(
    "Ask the host operator to disable or update the extension that provides Acme Places",
  );
  expectHostRecovery(notice);
});

it("explains safe mode the environment forces, without a button", async () => {
  serve({ active: true, reason: "env", integrationId: null });
  mount();

  const notice = await screen.findByRole("region", { name: "Safe mode is on" });
  expect(notice).toHaveTextContent("OPENMAPX_SAFE_MODE=1 keeps the API in safe mode.");
  expect(notice).toHaveTextContent(
    "remove the variable from infra/docker/.env, then run openmapx compose up on the host",
  );
  expect(notice).not.toHaveTextContent("openmapx control safe-mode off");
  expect(writes).toEqual([]);
  expect(within(notice).queryByRole("button")).not.toBeInTheDocument();
});

it("explains automatic safe mode that names no integration", async () => {
  serve({ active: true, reason: "automatic", integrationId: null });
  mount();

  const notice = await screen.findByRole("region", { name: "Safe mode is on" });
  expect(notice).toHaveTextContent(
    "OpenMapX stopped three times within ten minutes after installed extensions had started loading",
  );
  // A crash in built-in code is counted too, without a name.
  expect(notice).toHaveTextContent("The crashes name no extension.");
  expect(notice).toHaveTextContent("Ask the host operator to check the end of the API log.");
  expect(notice).toHaveTextContent("If it names none, the cause may be in OpenMapX itself.");
  expect(notice).not.toHaveTextContent("while  was loading");
  expectHostRecovery(notice);
});
