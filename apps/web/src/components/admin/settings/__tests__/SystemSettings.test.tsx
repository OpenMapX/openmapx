// @vitest-environment jsdom

import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { AdminDraftProvider } from "@/components/admin/AdminDraftProvider";
import { useBindAdminDraftOwner } from "@/lib/admin/adminDraftContext";
import {
  act,
  createQueryWrapper,
  createTestQueryClient,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://test.local" }),
}));

// These editor fixtures own settings responses, not a live browser session.
// Keep BetterAuth's delayed session cleanup outside their jsdom lifecycle.
vi.mock("@openmapx/core", async () => ({
  ...(await vi.importActual<typeof import("@openmapx/core")>("@openmapx/core")),
  authClient: { useSession: () => ({ data: null }), admin: {} },
}));

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

import { SystemSettings } from "../SystemSettings";

interface TestSetting {
  group: string;
  key: string;
  label: string;
  description?: string;
  type: string;
  options?: string[];
  secret: boolean;
  value: unknown;
  source: "default" | "database" | "env";
  envVar?: string;
  envOverride: boolean;
  showWhen?: { key: string; equals: unknown };
  unreadable?: true;
}

// The panel renders expanded only for the "general" group, so every fixture
// uses that id to make its fields (not just the summary badge) queryable.
function mockGroup(label: string, settings: TestSetting[]) {
  const groups = [{ id: "general", label, settings }];
  fetchMock.mockImplementation(async (_url: unknown, init?: unknown) =>
    Response.json(
      (init as RequestInit | undefined)?.method === "PATCH" ? { ok: true, groups } : { groups },
    ),
  );
}

afterEach(() => {
  fetchMock.mockReset();
});

describe("SystemSettings env-override handling", () => {
  it("shows the env-overrides badge and disables a visible env-overridden field", async () => {
    mockGroup("Data-Use Policy", [
      {
        group: "policy",
        key: "allowGreyArea",
        label: "Allow grey-area sources",
        type: "boolean",
        secret: false,
        value: true,
        source: "env",
        envVar: "DATA_USE_ALLOW_GREY_AREA",
        envOverride: true,
      },
    ]);

    render(<SystemSettings />, { wrapper: createQueryWrapper() });

    await screen.findByText("Allow grey-area sources");
    expect(screen.queryByText("env overrides")).not.toBeNull();
    expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(true);
  });

  it("displays the actual value of a non-secret env-overridden setting", async () => {
    mockGroup("General", [
      {
        group: "general",
        key: "instanceUrl",
        label: "Instance URL",
        type: "string",
        secret: false,
        value: "https://maps.example.com",
        source: "env",
        envVar: "PUBLIC_URL",
        envOverride: true,
      },
    ]);

    render(<SystemSettings focusKey="instanceUrl" />, { wrapper: createQueryWrapper() });
    const managed = await screen.findByRole("note");
    await waitFor(() => expect(managed).toHaveFocus());
    expect(managed).toHaveTextContent(/PUBLIC_URL/);
    const input = screen.getByLabelText("Instance URL") as HTMLInputElement;
    expect(input.value).toBe("https://maps.example.com");
    expect(input.disabled).toBe(true);
  });

  it("does not render a secret env value in the field", async () => {
    mockGroup("Email", [
      {
        group: "email",
        key: "smtpPassword",
        label: "Password",
        type: "string",
        secret: true,
        value: "***",
        source: "env",
        envVar: "SMTP_PASS",
        envOverride: true,
      },
    ]);

    render(<SystemSettings />, { wrapper: createQueryWrapper() });

    const input = (await screen.findByLabelText("Password")) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(input.value).not.toBe("***");
  });

  it("says when a stored secret cannot be decrypted, until a replacement is typed", async () => {
    mockGroup("Email", [
      {
        group: "email",
        key: "smtpPassword",
        label: "Password",
        type: "string",
        secret: true,
        value: "***",
        source: "database",
        envVar: "SMTP_PASS",
        envOverride: false,
        unreadable: true,
      },
    ]);

    render(<SystemSettings />, { wrapper: createQueryWrapper() });

    const input = (await screen.findByLabelText("Password")) as HTMLInputElement;
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/current secrets key cannot decrypt it/)).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "replacement" } });
    expect(input).toHaveAttribute("aria-invalid", "false");
    expect(screen.queryByText(/current secrets key cannot decrypt it/)).not.toBeInTheDocument();
  });
});

describe("SystemSettings focused sections", () => {
  it("renders only the settings selected for a setup section", async () => {
    mockGroup("Legal", [
      {
        group: "legal",
        key: "legalControllerName",
        label: "Controller name",
        type: "string",
        secret: false,
        value: "Example GmbH",
        source: "database",
        envOverride: false,
      },
      {
        group: "legal",
        key: "legalDsarCaseRetentionDays",
        label: "Case retention",
        type: "number",
        secret: false,
        value: 1095,
        source: "default",
        envOverride: false,
      },
    ]);

    render(
      <SystemSettings
        sections={[
          {
            id: "operator",
            groupId: "general",
            settingKeys: ["legalControllerName"],
            label: "Operator details",
            description: "Published controller facts",
            defaultExpanded: true,
          },
        ]}
        showHeader={false}
        showTransfer={false}
      />,
      { wrapper: createQueryWrapper() },
    );

    await screen.findByRole("heading", { name: /Operator details/ });
    expect(screen.getByLabelText("Controller name")).toBeInTheDocument();
    expect(screen.queryByLabelText("Case retention")).not.toBeInTheDocument();
  });

  it("blocks saving malformed JSON source declarations", async () => {
    mockGroup("Legal", [
      {
        group: "legal",
        key: "legalPrivacySources",
        label: "Privacy sources",
        type: "object",
        secret: false,
        value: [],
        source: "default",
        envOverride: false,
      },
    ]);

    render(<SystemSettings />, { wrapper: createQueryWrapper() });

    const input = await screen.findByLabelText("Privacy sources");
    fireEvent.change(input, { target: { value: "[{" } });

    expect(screen.getByText("Enter valid JSON.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Legal" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByText("Enter valid JSON.")).toBeNull();
    expect(screen.getByLabelText("Privacy sources")).toHaveValue("[]");
  });

  it("keeps the editor visible and reports a failed save", async () => {
    mockGroup("Legal", [
      {
        group: "legal",
        key: "legalControllerName",
        label: "Controller name",
        type: "string",
        secret: false,
        value: "",
        source: "default",
        envOverride: false,
      },
    ]);
    let requestCount = 0;
    fetchMock.mockImplementation(() => {
      requestCount += 1;
      return Promise.resolve(
        requestCount === 1
          ? Response.json({
              groups: [
                {
                  id: "general",
                  label: "Legal",
                  settings: [
                    {
                      group: "legal",
                      key: "legalControllerName",
                      label: "Controller name",
                      type: "string",
                      secret: false,
                      value: "",
                      source: "default",
                      envOverride: false,
                    },
                  ],
                },
              ],
            })
          : Response.json({ error: "invalid" }, { status: 400 }),
      );
    });

    render(<SystemSettings />, { wrapper: createQueryWrapper() });
    const input = await screen.findByLabelText("Controller name");
    fireEvent.change(input, { target: { value: "Example GmbH" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Legal" }));

    expect(await screen.findByText("invalid")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Example GmbH")).toBeInTheDocument();
  });

  it("keeps a JSON draft and its parsed value together across unrelated rerenders", async () => {
    mockGroup("Legal", [
      {
        group: "legal",
        key: "legalPrivacySources",
        label: "Privacy sources",
        type: "object",
        secret: false,
        value: [],
        source: "default",
        envOverride: false,
      },
    ]);
    const view = render(
      <SystemSettings
        sections={[
          { id: "operator", groupId: "general", label: "Operator", defaultExpanded: true },
        ]}
        settingText={(setting) => ({ label: setting.label })}
      />,
      { wrapper: createQueryWrapper() },
    );
    const source = '[{"title":"Regulator","url":"https://example.test/privacy"}]';

    fireEvent.change(await screen.findByLabelText("Privacy sources"), {
      target: { value: source },
    });
    view.rerender(
      <SystemSettings
        sections={[
          { id: "operator", groupId: "general", label: "Operator", defaultExpanded: true },
        ]}
        settingText={(setting) => ({ label: setting.label })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Save Operator" }));

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([, init]) => {
          if ((init as RequestInit | undefined)?.method !== "PATCH") return false;
          const body = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
          return JSON.stringify(body.legalPrivacySources) === source;
        }),
      ).toBe(true),
    );
    expect(screen.getByLabelText("Privacy sources")).toHaveValue(source);
  });

  it("updates a JSON draft when refreshed server data actually changes", async () => {
    mockGroup("Legal", [
      {
        group: "legal",
        key: "legalPrivacySources",
        label: "Privacy sources",
        type: "object",
        secret: false,
        value: [],
        source: "default",
        envOverride: false,
      },
    ]);
    const client = createTestQueryClient();
    render(<SystemSettings />, { wrapper: createQueryWrapper(client) });
    await screen.findByLabelText("Privacy sources");

    act(() => {
      client.setQueriesData(
        { queryKey: ["admin", "settings"] },
        {
          groups: [
            {
              id: "general",
              label: "Legal",
              settings: [
                {
                  group: "legal",
                  key: "legalPrivacySources",
                  label: "Privacy sources",
                  type: "object",
                  secret: false,
                  value: [{ title: "Updated source" }],
                  source: "database",
                  envOverride: false,
                },
              ],
            },
          ],
        },
      );
    });

    await waitFor(() =>
      expect(screen.getByLabelText("Privacy sources")).toHaveValue(
        JSON.stringify([{ title: "Updated source" }], null, 2),
      ),
    );
  });
});

describe("configured secret preservation", () => {
  it("omits an unchanged redacted key when saving the provider", async () => {
    mockGroup("Map", [
      {
        group: "map",
        key: "maptilerApiKey",
        label: "MapTiler API Key",
        type: "string",
        secret: true,
        value: "***",
        source: "database",
        envOverride: false,
      },
      {
        group: "map",
        key: "hostedBasemapProvider",
        label: "Hosted Vector Basemap",
        type: "select",
        options: ["auto", "openfreemap", "maptiler"],
        secret: false,
        value: "openfreemap",
        source: "database",
        envOverride: false,
      },
    ]);
    render(<SystemSettings />, { wrapper: createQueryWrapper() });
    await screen.findByLabelText("MapTiler API Key");
    fireEvent.mouseDown(screen.getByRole("combobox"));
    fireEvent.click(await screen.findByRole("option", { name: "maptiler" }));
    fireEvent.click(screen.getByRole("button", { name: "Save Map" }));
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(
        ([, init]) => (init as RequestInit | undefined)?.method === "PATCH",
      );
      assert.isDefined(patch, "no settings PATCH was sent");
      expect(JSON.parse(String((patch[1] as RequestInit).body))).toEqual({
        hostedBasemapProvider: "maptiler",
      });
    });
  });
});

it("keeps another administrator's clean field while saving only the dirty key", async () => {
  const settings = [
    {
      group: "general",
      key: "instanceName",
      label: "Instance Name",
      type: "string",
      secret: false,
      value: "old name",
      source: "database" as const,
      envOverride: false,
    },
    {
      group: "general",
      key: "instanceUrl",
      label: "Instance URL",
      type: "string",
      secret: false,
      value: "https://old.test",
      source: "database" as const,
      envOverride: false,
    },
  ];
  mockGroup("General", settings);
  const client = createTestQueryClient();
  render(<SystemSettings showTransfer={false} />, { wrapper: createQueryWrapper(client) });
  fireEvent.change(await screen.findByLabelText("Instance Name"), { target: { value: "mine" } });
  act(() =>
    client.setQueriesData(
      { queryKey: ["admin", "settings"] },
      {
        groups: [
          {
            id: "general",
            label: "General",
            settings: [settings[0], { ...settings[1], value: "https://other.test" }],
          },
        ],
      },
    ),
  );
  expect(screen.getByLabelText("Instance Name")).toHaveValue("mine");
  await waitFor(() =>
    expect(screen.getByLabelText("Instance URL")).toHaveValue("https://other.test"),
  );
  fireEvent.click(screen.getByRole("button", { name: "Save General" }));
  await waitFor(() => {
    const call = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === "PATCH",
    );
    assert.isDefined(call, "no settings PATCH was sent");
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      instanceName: "mine",
    });
  });
});

it("shares legal edits with another settings destination while disposing typed secrets", async () => {
  const settings = [
    {
      group: "general",
      key: "controller",
      label: "Controller",
      type: "string",
      secret: false,
      value: "saved controller",
      source: "database" as const,
      envOverride: false,
    },
    {
      group: "general",
      key: "password",
      label: "Password",
      type: "string",
      secret: true,
      value: "***",
      source: "database" as const,
      envOverride: false,
    },
    {
      group: "general",
      key: "instanceName",
      label: "Instance Name",
      type: "string",
      secret: false,
      value: "saved name",
      source: "database" as const,
      envOverride: false,
    },
  ];
  mockGroup("General", settings);
  const view = (topic: string) => (
    <AdminDraftProvider>
      <BoundSettings topic={topic} />
    </AdminDraftProvider>
  );
  const { rerender } = render(view("privacy"), { wrapper: createQueryWrapper() });
  fireEvent.change(await screen.findByLabelText("Controller"), {
    target: { value: "draft controller" },
  });
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: "synthetic typed secret" },
  });
  rerender(view("settings"));
  await waitFor(() => expect(screen.getByLabelText("Controller")).toHaveValue("draft controller"));
  expect(screen.getByLabelText("Password")).not.toHaveValue("synthetic typed secret");
  expect(screen.getByLabelText("Instance Name")).toHaveValue("saved name");
});
function BoundSettings({ topic }: { topic: string }) {
  useBindAdminDraftOwner({ apiUrl: "http://test.local", actorId: "admin", role: "admin" });
  return (
    <SystemSettings
      key={topic}
      showTransfer={false}
      sections={
        topic === "privacy"
          ? [
              {
                id: "legal",
                groupId: "general",
                settingKeys: ["controller", "password"],
                label: "Legal",
                defaultExpanded: true,
              },
            ]
          : undefined
      }
    />
  );
}

it("associates an unreadable boolean warning with the switch showing the default", async () => {
  mockGroup("General", [
    {
      group: "general",
      key: "invalidBoolean",
      label: "Flag",
      type: "boolean",
      secret: false,
      value: true,
      source: "database",
      envOverride: false,
      unreadable: true,
    },
  ]);
  render(<SystemSettings />, { wrapper: createQueryWrapper() });
  expect(await screen.findByRole("switch", { name: "Flag" })).toHaveAccessibleDescription(
    /stored value is not valid/i,
  );
});

describe("remote endpoint credentials", () => {
  function show(generation: string | null = null) {
    const target = {
      bindingKey: "a".repeat(64),
      integrationId: "reports",
      extensionId: "weather",
      version: "1.2.0",
      base: "https://reports.internal:8443/v1",
      privateAddresses: ["10.2.3.4"],
      operations: ["discover /sources", "query /features"],
      generation,
      unreadable: false,
    };
    const setting = {
      group: "policy",
      key: "dataUse.remoteBindings",
      label: "Remote extension operations",
      type: "object",
      source: "database",
      value: [],
      envOverride: false,
      secret: false,
      remoteCredentials: [target],
    } as const;
    mockGroup("Policy", [{ ...setting }]);
    render(<SystemSettings />, { wrapper: createQueryWrapper() });
    return target;
  }
  it("saves the credential separately and clears the password on submission", async () => {
    const target = show();
    const input = (await screen.findByLabelText("Proxy token")) as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(screen.getByText(target.base)).toBeTruthy();
    fireEvent.change(input, { target: { value: "sample-proxy-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Save token" }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true),
    );
    const [url, init] = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT") ?? [];
    expect(String(url)).toContain("/settings/remote-bindings/" + target.bindingKey + "/credential");
    expect(JSON.parse(init.body)).toEqual({ generation: null, token: "sample-proxy-token" });
    expect(input.value).toBe("");
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
  });
  it("confirms removal of the displayed generation and handles a stale form", async () => {
    const generation = "441bc79b-663e-473f-850b-c0cef00a3ad1";
    show(generation);
    const remove = await screen.findByRole("button", { name: "Remove token" });
    fireEvent.click(remove);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "private failure detail" }, { status: 409 }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
    await screen.findByText(/Review the latest settings/);
    const [url] = fetchMock.mock.calls.find(([, init]) => init?.method === "DELETE") ?? [];
    expect(String(url)).toContain("generation=" + generation);
    expect(screen.queryByText("private failure detail")).toBeNull();
  });
});

it("does not grant a replacement credential from an unsaved approval", async () => {
  const id = "remote.reports.discover";
  const grant = (code: string) => ({
    group: "policy",
    key: "dataUse.approvedSources",
    label: "Approvals",
    type: "string",
    secret: false,
    value: "",
    source: "database" as const,
    envOverride: false,
    options: [id],
    providerChoices: [{ id, code, name: "Reports", reason: "approval", mode: "" }],
  });
  mockGroup("General", [grant("first")]);
  const client = createTestQueryClient();
  render(<SystemSettings />, { wrapper: createQueryWrapper(client) });
  fireEvent.mouseDown(await screen.findByRole("combobox"));
  fireEvent.click(await screen.findByRole("option"));
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
  act(() => {
    client.setQueriesData(
      { queryKey: ["admin", "settings"] },
      { groups: [{ id: "general", label: "General", settings: [grant("second")] }] },
    );
  });
  await screen.findByText(/Settings changed. Check again./);
  expect(screen.getByRole("button", { name: /^Save/ })).toBeDisabled();
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
});
