import type { AdminExtensionSetting } from "@openmapx/core/api-contracts";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminJobEffectsProvider } from "@/lib/admin/adminJobEffects";
import { cleanup, createTestQueryClient, render, screen, userEvent, waitFor } from "@/test";
import { job } from "../activity/__tests__/fixtures";
import { ExtensionSettingsDialog } from "./ExtensionSettingsDialog";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));

const SETTINGS: AdminExtensionSetting[] = [
  {
    key: "secretsKey",
    secret: true,
    generated: true,
    required: false,
    hasValue: true,
    targets: [{ component: "integration:ingest", key: "SECRETS_KEY" }],
  },
  {
    key: "instanceId",
    secret: false,
    generated: false,
    required: true,
    hasValue: true,
    value: "maps.example.org",
    targets: [{ component: "integration:ingest", key: "INSTANCE_ID" }],
  },
  {
    key: "relayToken",
    secret: true,
    generated: false,
    required: false,
    hasValue: true,
    targets: [{ component: "integration:ingest", key: "RELAY_TOKEN" }],
  },
  {
    key: "logLevel",
    secret: false,
    generated: false,
    required: false,
    hasValue: true,
    value: "trace",
    attention: {
      code: "value-refused",
      message: "The stored value no longer reaches its targets; enter a new one.",
    },
    targets: [{ component: "integration:ingest", key: "LOG_LEVEL" }],
  },
];

let calls: { url: URL; init: RequestInit }[] = [];
let respond: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined;
const puts = () => calls.filter((call) => call.init.method === "PUT");

beforeEach(() => {
  calls = [];
  respond = () => undefined;
  vi.stubGlobal("fetch", (raw: string, init: RequestInit = {}) => {
    const url = new URL(raw, window.location.origin);
    calls.push({ url, init });
    const answer = respond(url, init);
    if (answer) return answer;
    if (url.pathname.includes("/jobs/")) return Response.json(job({ id: "job-apply-1" }));
    if (init.method === "PUT") return Response.json({ jobIds: ["job-apply-1"] }, { status: 202 });
    return Response.json({ settings: SETTINGS });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount(onClose = vi.fn()) {
  const qc = createTestQueryClient();
  qc.setDefaultOptions({ queries: { retry: false } });
  render(
    <QueryClientProvider client={qc}>
      <AdminJobEffectsProvider>
        <ExtensionSettingsDialog
          extensionId="demo-ext"
          extensionName="Demo"
          open
          onClose={onClose}
        />
      </AdminJobEffectsProvider>
    </QueryClientProvider>,
  );
  return onClose;
}

describe("the settings of an installed extension", () => {
  it("leaves a mixed secret on the host while saving an integration-only edit", async () => {
    const mixed: AdminExtensionSetting = {
      key: "mixedToken",
      secret: true,
      required: true,
      generated: false,
      hasValue: false,
      targets: [
        { component: "integration:ingest", key: "TOKEN" },
        { component: "service:relay", key: "TOKEN" },
      ],
    };
    respond = (_url, init) =>
      init.method !== "PUT" ? Response.json({ settings: [...SETTINGS, mixed] }) : undefined;
    mount();
    expect(
      await screen.findByText(
        (_, node) =>
          node?.tagName === "CODE" &&
          node.textContent === "openmapx ext settings <id> --set-file <key>=-",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText(/mixedToken/)).toBeNull();
    const instance = screen.getByLabelText(/instanceId/);
    await userEvent.clear(instance);
    await userEvent.type(instance, "new.example.org");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(String(puts()[0]?.init.body)).not.toContain("mixedToken");
  });
  it("keeps the editor open while a save is pending", async () => {
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    respond = (_, init) => (init.method === "PUT" ? pending : undefined);
    const close = mount();
    const instance = await screen.findByLabelText(/instanceId/);
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await userEvent.type(instance, "x");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    expect(close).not.toHaveBeenCalled();
    finish(Response.json({ jobIds: ["job-apply-1"] }, { status: 202 }));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  });
  it("loads the settings, saves only the changed value and closes", async () => {
    const onClose = mount();
    expect(await screen.findByRole("dialog", { name: "Settings of Demo" })).toBeInTheDocument();
    const instance = await screen.findByLabelText(/instanceId/);
    expect(calls[0]?.url.pathname).toBe("/api/admin/extensions/demo-ext/settings");
    expect(instance).toHaveValue("maps.example.org");
    await userEvent.clear(instance);
    await userEvent.type(instance, "new.example.org");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(JSON.parse(String(puts()[0]?.init.body))).toEqual({
      values: { instanceId: "new.example.org" },
    });
    expect(new Headers(puts()[0]?.init.headers).get("idempotency-key")).toMatch(
      /^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/,
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("never fills in a secret, shows a generated one without a field, and the stored value's problem", async () => {
    mount();
    const token = await screen.findByLabelText(/relayToken/);
    expect(token).toHaveAttribute("type", "password");
    expect(token).toHaveValue("");
    expect(screen.queryByLabelText(/secretsKey/)).toBeNull();
    expect(screen.getByText("Created automatically.")).toBeInTheDocument();
    expect(screen.getByText(/no longer reaches its targets/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("keeps a required value from being cleared", async () => {
    mount();
    await userEvent.clear(await screen.findByLabelText(/instanceId/));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByText("Required")).toBeInTheDocument();
  });

  it("puts a value the server refuses on its field and keeps the dialog open", async () => {
    respond = (_url, init) =>
      init.method === "PUT"
        ? Response.json(
            {
              code: "INVALID_EXTENSION_SETTING",
              error:
                'Setting "logLevel": service "ingest" refuses it: "LOG_LEVEL" must be one of: info, debug',
            },
            { status: 400 },
          )
        : undefined;
    const onClose = mount();
    const level = await screen.findByLabelText(/logLevel/);
    await userEvent.clear(level);
    await userEvent.type(level, "loud");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText(
        'service "ingest" refuses it: "LOG_LEVEL" must be one of: info, debug',
      ),
    ).toHaveAttribute("role", "alert");
    expect(level).toHaveAttribute("aria-invalid", "true");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("drops an entered secret once the request has been answered", async () => {
    respond = (_url, init) =>
      init.method === "PUT"
        ? Response.json(
            { code: "INVALID_EXTENSION_SETTING", error: 'Setting "logLevel": not a level' },
            { status: 400 },
          )
        : undefined;
    mount();
    const level = await screen.findByLabelText(/logLevel/);
    await userEvent.clear(level);
    await userEvent.type(level, "loud");
    await userEvent.type(screen.getByLabelText(/relayToken/), "typed-secret");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("not a level")).toBeInTheDocument();
    expect(screen.getByLabelText(/relayToken/)).toHaveValue("");
    expect(level).toHaveValue("loud");
  });

  it("keeps the request key when a retry only refills the secrets the dialog cleared", async () => {
    let attempt = 0;
    respond = (_url, init) => {
      if (init.method !== "PUT") return undefined;
      attempt += 1;
      return attempt === 1 ? Response.json({ error: "Unavailable" }, { status: 503 }) : undefined;
    };
    const onClose = mount();
    const token = await screen.findByLabelText(/relayToken/);
    await userEvent.type(token, "typed-secret");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    await waitFor(() => expect(token).toHaveValue(""));
    await userEvent.type(token, "typed-secret");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(puts()).toHaveLength(2));
    const key = (index: number) => new Headers(puts()[index]?.init.headers).get("idempotency-key");
    expect(key(1)).toBe(key(0));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("sends a new request key after an edit that follows a refused key", async () => {
    let attempt = 0;
    respond = (_url, init) => {
      if (init.method !== "PUT") return undefined;
      attempt += 1;
      return attempt === 1
        ? Response.json(
            {
              code: "IDEMPOTENCY_KEY_REUSED",
              error: "Idempotency-Key belongs to a settings request with other values",
            },
            { status: 409 },
          )
        : undefined;
    };
    const onClose = mount();
    const instance = await screen.findByLabelText(/instanceId/);
    await userEvent.type(instance, ".eu");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/were sent before with other values/)).toBeInTheDocument();
    await userEvent.type(instance, "x");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(puts()).toHaveLength(2));
    const key = (index: number) => new Headers(puts()[index]?.init.headers).get("idempotency-key");
    expect(key(1)).not.toBe(key(0));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("shows an unset optional setting as an empty optional field and allows clearing a set one", async () => {
    const optionalSettings: AdminExtensionSetting[] = [
      {
        key: "crowdLicense",
        secret: false,
        generated: false,
        required: false,
        hasValue: false,
        targets: [{ component: "integration:ingest", key: "CROWD_LICENSE" }],
      },
      {
        key: "crowdSourceUri",
        secret: false,
        generated: false,
        required: false,
        hasValue: true,
        value: "https://crowd.example.org",
        targets: [{ component: "integration:ingest", key: "CROWD_SOURCE_URI" }],
      },
    ];
    respond = (_url, init) =>
      init.method !== "PUT" ? Response.json({ settings: optionalSettings }) : undefined;
    const onClose = mount();
    const license = await screen.findByLabelText(/crowdLicense/);
    const sourceUri = await screen.findByLabelText(/crowdSourceUri/);
    expect(license).toHaveValue("");
    expect(license).not.toBeRequired();
    expect(sourceUri).toHaveValue("https://crowd.example.org");
    expect(screen.getAllByText("Optional")).toHaveLength(2);
    await userEvent.clear(sourceUri);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(JSON.parse(String(puts()[0]?.init.body))).toEqual({
      values: { crowdSourceUri: "" },
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});
