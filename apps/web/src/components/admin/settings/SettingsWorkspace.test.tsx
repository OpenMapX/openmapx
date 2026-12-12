import { de, en } from "@openmapx/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, createQueryWrapper, render, screen, waitFor } from "@/test";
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
