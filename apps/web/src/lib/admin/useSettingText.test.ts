// biome-ignore-all lint/style/noRestrictedImports: the test reads the catalogues it checks.
import de from "@openmapx/i18n/locales/de.json";
import en from "@openmapx/i18n/locales/en.json";
import { renderHook } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { createElement, type ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { useSettingText } from "./useSettingText";

function renderSettingText(locale: "en" | "de") {
  const messages = locale === "de" ? de : en;
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(NextIntlClientProvider, { locale, messages, children });
  return renderHook(() => useSettingText(), { wrapper }).result.current;
}

describe("useSettingText", () => {
  it("shows the extension settings in German", () => {
    const settingText = renderSettingText("de");
    expect(
      settingText({
        key: "extensions.revocationCheck",
        label: "Check the extension revocation list daily",
      }).label,
    ).toBe("Sperrliste für Erweiterungen täglich prüfen");
    expect(
      settingText({ key: "extensions.catalogSource", label: "Extension catalogue source" }),
    ).toMatchObject({
      label: "Quelle des Erweiterungskatalogs",
      description: expect.stringMatching(/^„Aktuell“ liest den Katalog in seinem heutigen Stand/),
    });
  });

  it("keeps the server's English text for a setting the catalogue does not know", () => {
    const settingText = renderSettingText("de");
    expect(
      settingText({ key: "extensions.later", label: "Later", description: "Added later" }),
    ).toEqual({ label: "Later", description: "Added later" });
  });
});
