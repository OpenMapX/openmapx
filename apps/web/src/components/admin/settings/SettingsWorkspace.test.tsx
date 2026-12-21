import { de, en } from "@openmapx/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, createQueryWrapper, render, screen, userEvent, waitFor, within } from "@/test";
import { adminTestHistory } from "@/test/adminNavigation";
import { createAttentionFixture } from "../../../../e2e/admin-attention-fixtures.mts";
import adminFixtures from "../../../../e2e/admin-fixtures.json";
import {
  createNotificationsFixture,
  type NotificationState,
  notificationsOverview,
} from "../../../../e2e/admin-notifications-fixtures.mts";
import { SettingsWorkspace } from "./SettingsWorkspace";
import type { ResolvedSetting } from "./SystemSettings";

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

function renderWorkspace(topic: Parameters<typeof SettingsWorkspace>[0]["topic"], locale = "en") {
  render(
    <NextIntlClientProvider locale={locale} messages={locale === "en" ? en : de}>
      <SettingsWorkspace topic={topic} />
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
}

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
  renderWorkspace(topic);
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
      if (request.method === "PATCH" && pathname === "/api/admin/settings") {
        return Response.json({ ok: true, ...settings(pathname, "GET")?.body });
      }
      const answer =
        settings(pathname, request.method) ?? attention(pathname, request.method) ?? undefined;
      return answer
        ? Response.json(answer.body, { status: answer.status ?? 200 })
        : Response.json({ error: "Not found" }, { status: 404 });
    }),
  );
  renderWorkspace("notifications");
  return requests;
}

describe("notifications settings", () => {
  it("distinguishes service restarts from delivery and leaves a test independent of edits", async () => {
    const requests = renderNotifications("webhook");
    const user = userEvent.setup();
    const severity = await screen.findByRole("combobox", { name: "Notify about problems" });
    expect(severity).toHaveAccessibleDescription(/Off/);
    expect(screen.getByRole("heading", { name: "Automatic recovery" })).toBeVisible();
    const watchdog = screen.getByRole("switch", { name: "Restart unhealthy services" });
    expect(watchdog).toHaveAccessibleDescription(/restart/i);
    // Only the host sets the watchdog policy.
    expect(watchdog).toBeDisabled();
    expect(screen.getByText(/saved channels.*active administrators/i)).toBeVisible();
    const save = screen.getByRole("button", { name: "Save changes" });
    expect(save).toBeDisabled();
    const email = screen.getByRole("switch", { name: "Email notifications" });
    await user.click(email);
    expect(save).toBeEnabled();
    expect(screen.getByText("Unsaved change")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Test saved alert channels" }));
    await screen.findByText("Email: Sent");
    expect(requests).not.toContain("PATCH /api/admin/settings");
    expect(email).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(email).toBeChecked();
    expect(save).toBeDisabled();
    expect(screen.queryByText("Unsaved change")).toBeNull();
  });

  it("clears notification test results after replacing a masked webhook", async () => {
    renderNotifications("webhook");
    const user = userEvent.setup();
    const webhook = await screen.findByLabelText("Notification webhook URL");
    await user.click(screen.getByRole("button", { name: "Test saved alert channels" }));
    await screen.findByText("Webhook: Sent");
    await user.clear(webhook);
    await user.type(webhook, "https://replacement.test/hook");
    expect(screen.getByText("Webhook: Sent")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByText("Webhook: Sent")).toBeNull());
    expect(webhook).toHaveValue("***");
  });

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
    const button = await screen.findByRole("button", { name: "Test saved alert channels" });
    const result = screen.getByRole("status", { name: "Test notification" });
    await user.click(button);
    expect(await within(result).findByText(`Email: ${email}`)).toBeTruthy();
    expect(within(result).getByText(`Webhook: ${webhook}`)).toBeTruthy();
    if (webhook === "Failed")
      expect(within(result).getByText(/Check the saved webhook URL/)).toBeVisible();
    expect(requests).toContain("POST /api/admin/attention/test-notification");
  });

  it("says when the test could not be sent at all", async () => {
    renderNotifications("webhook", 429);
    const user = userEvent.setup();
    const button = await screen.findByRole("button", { name: "Test saved alert channels" });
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
    await user.click(screen.getByRole("button", { name: "Test saved alert channels" }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it("shows a failing delivery channel", async () => {
    renderNotifications("delivery-failing");
    expect(await screen.findByText(/Notifications by email are failing/)).toBeTruthy();
    expect(screen.queryByText(/Notifications by webhook are failing/)).toBeNull();
  });
});

it("offers recovery from a failed load and explains a missing topic", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ error: "Failed" }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ groups: [] }));
  vi.stubGlobal("fetch", fetch);
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SettingsWorkspace topic="map" />
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
  expect(screen.getByRole("status", { name: "Loading settings" })).toHaveAttribute(
    "aria-busy",
    "true",
  );
  await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect(await screen.findByText("No settings are available for this topic.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

it("reveals and focuses an addressable setting", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ groups })),
  );
  adminTestHistory.reset("/admin/settings/email?field=emailField");
  renderWorkspace("email");
  await waitFor(() => expect(screen.getByLabelText("email field")).toHaveFocus());
});

const permissionKey = "osmQuery.allowPublicOverpass";
function renderOverpassSetting(locale: string, overrides: Partial<ResolvedSetting> = {}) {
  const writes: unknown[] = [];
  const map = groups.find((group) => group.id === "map");
  if (!map) throw new Error("Missing map fixture");
  const setting = {
    ...map.settings[0],
    key: permissionKey,
    subgroup: "osmQuery",
    type: "boolean",
    value: true,
    ...overrides,
  };
  vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      writes.push(JSON.parse(String(init.body)));
      delete setting.dispatchSuspended;
    }
    return Response.json({
      ...(init?.method === "PATCH" ? { ok: true } : {}),
      groups: [{ ...map, settings: [setting, ...map.settings] }],
    });
  });
  renderWorkspace("map", locale);
  return writes;
}

it.each([
  ["en", "Allow public Overpass API", /search terms/],
  ["de", "Öffentliche Overpass-API erlauben", /Suchbegriffe/],
] as const)("discloses both public hosts beside the %s switch", async (locale, label, data) => {
  renderOverpassSetting(locale);
  const field = await screen.findByRole("switch", { name: label });
  expect(field).toBeChecked();
  expect(field).toHaveAccessibleDescription(data);
  const hosts = /overpass-api\.de.*overpass\.kumi\.systems/;
  expect(field).toHaveAccessibleDescription(hosts);
  expect(screen.getByText(hosts)).toBeVisible();
});

it.each([
  ["en", "Save again", /requests are suspended/],
  ["de", "Erneut speichern", /Dienste sind ausgesetzt/],
] as const)("re-saves only the suspended permission in %s", async (locale, action, warning) => {
  const writes = renderOverpassSetting(locale, { source: "database", dispatchSuspended: true });
  const button = await screen.findByRole("button", { name: action });
  expect(screen.getByText(warning)).toBeVisible();
  await userEvent.setup().click(button);
  await waitFor(() => expect(screen.queryByText(warning)).toBeNull());
  expect(writes).toEqual([{ [permissionKey]: true }]);
  expect(button).not.toBeInTheDocument();
});

it.each([
  ["en", true, /environment variable/i],
  ["de", true, /Umgebungsvariable/],
  ["en", false, /could not read/i],
  ["de", false, /Einstellungen nicht lesen/i],
] as const)(
  "explains suspension without a retry in %s (locked %s)",
  async (locale, locked, message) => {
    renderOverpassSetting(locale, {
      source: locked ? "env" : "database",
      envOverride: locked,
      dispatchSuspended: true,
      ...(locked ? { envVar: "OSM_QUERY_ALLOW_PUBLIC_OVERPASS" } : { dispatchReadFailed: true }),
    });
    expect(await screen.findByRole("switch")).toBeChecked();
    expect(within(screen.getByRole("alert")).getByText(message)).toBeVisible();
    expect(screen.queryByRole("button", { name: /save again|erneut speichern/i })).toBeNull();
  },
);

it("keeps the two source restrictions independent", async () => {
  const settings = ["dataUse.allowGreyArea", "dataUse.allowNonCommercial"].map((key) => ({
    group: "policy",
    key,
    label: key,
    value: true,
    type: "boolean",
    secret: false,
    source: "default",
    envOverride: false,
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ groups: [{ id: "policy", label: "Policy", settings }] })),
  );
  renderWorkspace("data-use");
  const grey = await screen.findByRole("radiogroup", { name: "Unclear or undocumented terms" });
  await userEvent.click(within(grey).getByRole("radio", { name: "Exclude" }));
  expect(within(grey).getByRole("radio", { name: "Exclude" })).toBeChecked();
  const commercial = screen.getByRole("radiogroup", { name: "Non-commercial sources" });
  expect(within(commercial).getByRole("radio", { name: "Allow (default)" })).toBeChecked();
  expect(screen.getByText("1 setting to save")).toBeVisible();
});
