import type { AdminServiceHealth } from "@openmapx/core/api-contracts";
import { de, en } from "@openmapx/i18n";
import { render } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import { ServiceHealthLabel } from "./ServiceHealthLabel";

function rendered(health: AdminServiceHealth, locale: "en" | "de" = "en") {
  return render(
    <NextIntlClientProvider locale={locale} messages={locale === "en" ? en : de}>
      <ServiceHealthLabel health={health} />
    </NextIntlClientProvider>,
  ).container.textContent;
}

describe("a service's health beside its status", () => {
  it.each([
    ["healthy", "Healthy"],
    ["unhealthy", "Unhealthy"],
    ["starting", "Starting"],
  ] as const)("names %s", (health, word) => {
    expect(rendered(health)).toBe(word);
  });

  it("shows nothing without a health check or while the health is unknown", () => {
    expect(rendered("none")).toBe("");
    expect(rendered("unknown")).toBe("");
  });

  it("names it in German", () => {
    expect(rendered("unhealthy", "de")).toBe("Nicht gesund");
  });
});
