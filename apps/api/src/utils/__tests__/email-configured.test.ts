import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db", () => ({ db: {} }));
vi.mock("../../redis", () => ({ redis: {} }));
const settings = vi.hoisted(() => ({
  values: {} as Record<string, string>,
  secrets: new Set<string>(),
}));
vi.mock("../../services/settings", () => ({
  resolveSetting: async (key: string) => settings.values[key] ?? "",
  resolveSettingValues: () => {
    throw Error("Secrets must not be decrypted");
  },
  storedSecretSettingKeys: async () => settings.secrets,
  settingDefinition: (key: string) => key,
  settingFromEnvironment: (key: string) => settings.values[key] || undefined,
}));

import { activeProvider, mailConfigured } from "../email";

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
});
