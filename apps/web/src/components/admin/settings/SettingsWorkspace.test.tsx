import { de, en } from "@openmapx/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, createQueryWrapper, fireEvent, render, screen, waitFor } from "@/test";
import { adminTestHistory } from "@/test/adminNavigation";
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
