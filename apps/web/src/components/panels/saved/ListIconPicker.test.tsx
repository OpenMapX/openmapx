import { createTheme, ThemeProvider } from "@mui/material/styles";
import { render } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { expect, it, vi } from "vitest";
import { ListIconPicker } from "./ListIconPicker";

const picker = vi.hoisted(() => vi.fn((_props: Record<string, unknown>) => null));
vi.mock("@emoji-mart/react", () => ({ default: picker }));

const theme = createTheme({ colorSchemes: { light: true, dark: true } });

it.each([
  ["en", "light", "Search"],
  ["de", "dark", "Suchen"],
] as const)("speaks %s in %s colors", (locale, mode, search) => {
  render(
    <ThemeProvider theme={theme} defaultMode={mode} storageManager={null}>
      <NextIntlClientProvider locale={locale} messages={{}}>
        <ListIconPicker onSelect={() => {}} />
      </NextIntlClientProvider>
    </ThemeProvider>,
  );
  expect(picker.mock.lastCall?.[0]).toMatchObject({ theme: mode, i18n: { search } });
});
