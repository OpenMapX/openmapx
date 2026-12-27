import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db", () => ({ db: {} }));
vi.mock("../../redis-control", () => ({ controlRedis: {} }));
const settings = vi.hoisted(() => ({
  values: {} as Record<string, string>,
  secrets: new Set<string>(),
}));
vi.mock("../../services/settings", () => ({
  resolveSetting: async (key: string) => settings.values[key] ?? "",
  resolveSettingValues: async (keys: string[]) => {
    if (!keys.every((key) => key === "smtp.host" || key === "smtp.port"))
      throw Error("Secrets must not be decrypted");
    return Object.fromEntries(
      keys.map((key) => [key, key === "smtp.port" ? 587 : (settings.values[key] ?? "")]),
    );
  },
  storedSecretSettingKeys: async () => settings.secrets,
  settingDefinition: (key: string) => key,
  settingFromEnvironment: (key: string) => settings.values[key] || undefined,
}));

import { activeProvider, mailConfigured, mailServer } from "../email";

afterEach(() => {
  settings.values = {};
  settings.secrets.clear();
});
describe("mail configuration presence", () => {
  it.each([
    [{}, false, "smtp"],
    [{ "smtp.host": "mail.example.net" }, true, "smtp"],
    [{ "smtp.host": "   " }, false, "smtp"],
    [{ "lettermint.apiToken": "set" }, true, "lettermint"],
    [
      {
        "emaillabs.appKey": "set",
        "emaillabs.secretKey": "set",
        "emaillabs.smtpAccount": "account",
      },
      true,
      "emaillabs",
    ],
  ] as const)(
    "reports configuration without loading secrets: %j",
    async (values, configured, provider) => {
      settings.values = values;
      expect(await mailConfigured()).toBe(configured);
      expect(await activeProvider()).toBe(provider);
    },
  );
  it("counts stored provider credentials without decrypting them", async () => {
    settings.secrets.add("lettermint.apiToken");
    expect(await mailConfigured()).toBe(true);
  });
  it("names the mail server without loading secrets", async () => {
    settings.values = { "smtp.host": " mail.example.net " };
    expect(await mailServer()).toEqual({ provider: "smtp", host: "mail.example.net", port: 587 });
    settings.secrets.add("lettermint.apiToken");
    expect(await mailServer()).toMatchObject({ provider: "lettermint" });
  });
});
