import de from "@openmapx/i18n/locales/de.json";
import { renderHook } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { expect, it } from "vitest";
import { useWindDirection } from "./useWindDirection";

const wrapper = ({ children }: { children: ReactNode }) => (
  <NextIntlClientProvider locale="de" messages={de} timeZone="Europe/Berlin">
    {children}
  </NextIntlClientProvider>
);

it("names the direction in the language of the app", () => {
  const { result } = renderHook(() => useWindDirection(), { wrapper });
  expect([0, 90, 135, 270].map(result.current)).toEqual(["N", "O", "SO", "W"]);
  expect(result.current(null)).toBeUndefined();
});
