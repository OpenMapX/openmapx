import { de, en } from "@openmapx/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  createQueryWrapper,
  fireEvent,
  render,
  screen,
  userEvent,
  waitFor,
  within,
} from "@/test";
import { adminTestHistory } from "@/test/adminNavigation";
import { createAttentionFixture } from "../../../../e2e/admin-attention-fixtures.mts";
import adminFixtures from "../../../../e2e/admin-fixtures.json";
import {
  createNotificationsFixture,
  type NotificationState,
  notificationsOverview,
} from "../../../../e2e/admin-notifications-fixtures.mts";
import { SettingsWorkspace } from "./SettingsWorkspace";

vi.mock(
  "next/navigation",
  async () => (await import("@/test/adminNavigation")).adminNavigationMock,
);
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://api.test" }),
}));
vi.mock("./AuthPolicySettings", () => ({
  AuthPolicySettings: () => <div>Effective authentication policy</div>,
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const groups = ["auth", "email", "map", "policy", "legal"].map((group) => ({
  id: group,
  label: group,
  settings: [
    {
      group,
      key: `${group}Field`,
      label: `${group} field`,
      value: "saved",
      type: "string",
      secret: false,
      source: "default",
      envOverride: false,
    },
  ],
}));
it.each([
  ["authentication", "auth"],
  ["email", "email"],
  ["map", "map"],
  ["data-use", "policy"],
] as const)("renders only the owning ordinary settings for %s", async (topic, group) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ groups })),
  );
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SettingsWorkspace topic={topic} />
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
  await screen.findByLabelText(`${group} field`);
  for (const other of groups.filter((entry) => entry.id !== group))
    expect(screen.queryByLabelText(`${other.id} field`)).toBeNull();
  expect(screen.queryAllByText("Effective authentication policy")).toHaveLength(
    topic === "authentication" ? 1 : 0,
  );
  expect(screen.queryByText("Platform configuration")).toBeNull();
  expect(screen.queryByText("Export settings")).toBeNull();
});
function renderNotifications(state: NotificationState, testStatus = 200) {
  const settings = createNotificationsFixture(state, adminFixtures["/api/admin/settings"]);
  const attention = createAttentionFixture(
    undefined,
    notificationsOverview(state, adminFixtures["/api/admin/overview"]),
  );
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const { pathname } = new URL(request.url);
      requests.push(`${request.method} ${pathname}`);
      if (request.method === "POST" && testStatus !== 200)
        return Response.json(
          { error: "Too many requests", retryAfter: 15 },
          { status: testStatus },
        );
      const answer =
        settings(pathname, request.method) ?? attention(pathname, request.method) ?? undefined;
      return answer
        ? Response.json(answer.body, { status: answer.status ?? 200 })
        : Response.json({ error: "Not found" }, { status: 404 });
    }),
  );
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SettingsWorkspace topic="notifications" />
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
  return requests;
}

describe("notifications settings", () => {
  it("lists the four settings and masks the webhook URL as a secret", async () => {
    renderNotifications("webhook");
    expect(await screen.findByLabelText("Notification webhook URL")).toHaveAttribute(
      "type",
      "password",
    );
    expect(screen.getAllByText("Notify about problems").length).toBeGreaterThan(0);
    expect(screen.getByRole("combobox")).toHaveTextContent("Warnings and critical problems");
    await userEvent.click(screen.getByRole("combobox"));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Warnings and critical problems",
      "Critical problems only",
      "Off",
    ]);
    await userEvent.keyboard("{Escape}");
    expect(screen.getByText("Email notifications")).toBeTruthy();
    expect(screen.getByText("Restart unhealthy services")).toBeTruthy();
    expect(screen.queryByText(/Mail is not configured/)).toBeNull();
    expect(screen.queryByText(/are failing/)).toBeNull();
  });

  it.each([
    ["email-only", "Sent", "Skipped"],
    ["test-sent", "Sent", "Sent"],
    ["test-failed", "Sent", "Failed"],
  ] as const)("shows each channel's test result in %s", async (state, email, webhook) => {
    const requests = renderNotifications(state);
    const user = userEvent.setup();
    const button = await screen.findByRole("button", { name: "Send test notification" });
    const result = screen.getByRole("status", { name: "Test notification" });
    await user.click(button);
    expect(await within(result).findByText(`Email: ${email}`)).toBeTruthy();
    expect(within(result).getByText(`Webhook: ${webhook}`)).toBeTruthy();
    expect(requests).toContain("POST /api/admin/attention/test-notification");
  });

  it("says when the test could not be sent at all", async () => {
    renderNotifications("webhook", 429);
    const user = userEvent.setup();
    const button = await screen.findByRole("button", { name: "Send test notification" });
    // One live region is mounted before the request, so its later text is announced.
    const region = screen.getByRole("status", { name: "Test notification" });
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(region).toBeEmptyDOMElement();
    await user.click(button);
    expect(await within(region).findByText(/The test notification could not be sent/)).toBeTruthy();
    expect(within(region).queryByText(/Email:/)).toBeNull();
  });

  it("links to the email settings while mail is not configured", async () => {
    renderNotifications("mail-not-configured");
    expect(await screen.findByText(/Mail is not configured/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Email settings" })).toHaveAttribute(
      "href",
      "/admin/settings/email",
    );
  });

  it("reads the attention list again after a test, which may have cleared a failure", async () => {
    const requests = renderNotifications("delivery-failing");
    const user = userEvent.setup();
    await screen.findByText(/Notifications by email are failing/);
    const reads = () => requests.filter((line) => line === "GET /api/admin/attention").length;
    const before = reads();
    expect(before).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: "Send test notification" }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it("shows a failing delivery channel", async () => {
    renderNotifications("delivery-failing");
    expect(await screen.findByText(/Notifications by email are failing/)).toBeTruthy();
    expect(screen.queryByText(/Notifications by webhook are failing/)).toBeNull();
  });
});

it("reveals and focuses an addressable setting", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ groups })),
  );
  adminTestHistory.reset("/admin/settings/email?field=emailField");
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SettingsWorkspace topic="email" />
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
  await waitFor(() => expect(screen.getByLabelText("email field")).toHaveFocus());
});

it.each([
  [
    "en",
    "Allow public Overpass API",
    /map areas and search terms.*overpass-api.de.*overpass.kumi.systems.*own Overpass URL/,
  ],
  [
    "de",
    "Öffentliche Overpass-API erlauben",
    /Kartenausschnitte und Suchbegriffe.*overpass-api.de.*overpass.kumi.systems.*eigene Overpass-URL/,
  ],
] as const)(
  "explains public dispatch beside the %s map setting",
  async (locale, label, disclosure) => {
    const setting = {
      group: "map",
      subgroup: "osmQuery",
      key: "osmQuery.allowPublicOverpass",
      label: "Server label",
      type: "boolean",
      value: true,
      source: "default",
      secret: false,
      envOverride: false,
    };
    vi.stubGlobal("fetch", async () =>
      Response.json({ groups: [{ id: "map", label: "Map", settings: [setting] }] }),
    );
    render(
      <NextIntlClientProvider locale={locale} messages={locale === "en" ? en : de}>
        <SettingsWorkspace topic="map" />
      </NextIntlClientProvider>,
      { wrapper: createQueryWrapper() },
    );
    const field = await screen.findByRole("switch", { name: label });
    expect(field).toBeChecked();
    expect(field).toHaveAccessibleDescription(disclosure);
    expect(screen.getByText(disclosure)).toBeVisible();
  },
);

it.each([
  ["en", "Save again", /Public Overpass requests are suspended/],
  ["de", "Erneut speichern", /Anfragen an öffentliche Overpass-Dienste sind ausgesetzt/],
] as const)(
  "shows suspension and re-saves only the unchanged permission in %s",
  async (locale, action, warning) => {
    const key = "osmQuery.allowPublicOverpass";
    const writes: unknown[] = [];
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      const patch = init?.method === "PATCH";
      if (patch) writes.push(JSON.parse(String(init.body)));
      const setting = {
        group: "map",
        subgroup: "osmQuery",
        key,
        label: "Permission",
        type: "boolean",
        value: true,
        source: "database",
        secret: false,
        envOverride: false,
        ...(writes.length ? {} : { dispatchSuspended: true }),
      };
      return Response.json({
        ...(patch ? { ok: true } : {}),
        groups: [
          {
            id: "map",
            label: "Map",
            settings: [
              setting,
              { ...setting, key: "another", label: "Another", dispatchSuspended: undefined },
            ],
          },
        ],
      });
    });
    render(
      <NextIntlClientProvider locale={locale} messages={locale === "en" ? en : de}>
        <SettingsWorkspace topic="map" />
      </NextIntlClientProvider>,
      { wrapper: createQueryWrapper() },
    );
    expect((await screen.findAllByRole("switch"))[0]).toBeChecked();
    expect(screen.getByText(warning)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: action }));
    await waitFor(() => expect(writes).toEqual([{ [key]: true }]));
    await waitFor(() => expect(screen.queryByText(warning)).toBeNull());
    expect(screen.queryByRole("button", { name: action })).toBeNull();
  },
);

it.each([
  ["en", true, /environment variable.*administrator/i],
  ["de", true, /Umgebungsvariable.*Administration/],
  ["en", false, /could not read.*settings.*logs/i],
  ["de", false, /Einstellungen nicht lesen.*Protokolle/i],
] as const)(
  "explains suspension without a save prompt in %s (locked %s)",
  async (locale, locked, message) => {
    const setting = {
      group: "map",
      subgroup: "osmQuery",
      key: "osmQuery.allowPublicOverpass",
      label: "Permission",
      type: "boolean",
      value: true,
      source: locked ? "env" : "database",
      secret: false,
      envOverride: locked,
      dispatchSuspended: true,
      ...(locked ? { envVar: "OSM_QUERY_ALLOW_PUBLIC_OVERPASS" } : { dispatchReadFailed: true }),
    };
    vi.stubGlobal("fetch", async () =>
      Response.json({ groups: [{ id: "map", label: "Map", settings: [setting] }] }),
    );
    render(
      <NextIntlClientProvider locale={locale} messages={locale === "en" ? en : de}>
        <SettingsWorkspace topic="map" />
      </NextIntlClientProvider>,
      { wrapper: createQueryWrapper() },
    );
    expect(await screen.findByRole("switch")).toBeChecked();
    expect(screen.getByText(message)).toBeVisible();
    expect(screen.queryByText(/save.*again|speichere.*erneut|erneut speichern/i)).toBeNull();
  },
);
