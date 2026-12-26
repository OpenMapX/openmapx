import Alert from "@mui/material/Alert";
import Autocomplete from "@mui/material/Autocomplete";
import CircularProgress from "@mui/material/CircularProgress";
import Rating from "@mui/material/Rating";
import { ThemeProvider } from "@mui/material/styles";
import TextField from "@mui/material/TextField";
import de from "@openmapx/i18n/locales/de.json";
import { fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { AdminThemeProvider } from "@/components/admin/shared/AdminThemeProvider";
import { localizedAppTheme } from "./appTheme";

function GermanTheme({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider theme={localizedAppTheme(useTranslations("common"))}>{children}</ThemeProvider>
  );
}

function renderInGerman(children: ReactNode) {
  return render(
    <NextIntlClientProvider locale="de" messages={{ common: de.common }}>
      <GermanTheme>{children}</GermanTheme>
    </NextIntlClientProvider>,
  );
}

describe("localizedAppTheme", () => {
  it.each([
    ["the map", (children: ReactNode) => children],
    ["the admin", (children: ReactNode) => <AdminThemeProvider>{children}</AdminThemeProvider>],
  ])("translates the words Material UI adds to its controls on %s", (_name, wrap) => {
    renderInGerman(
      wrap(
        <>
          <Alert onClose={() => {}}>Hinweis</Alert>
          <CircularProgress />
          <Rating readOnly value={4.5} precision={0.5} />
          <Rating readOnly value={1} />
          <Autocomplete
            options={["Audi"]}
            defaultValue="Audi"
            renderInput={(params) => <TextField {...params} label="Fahrzeug" />}
          />
        </>,
      ),
    );

    expect(screen.getByRole("button", { name: "Schließen" })).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Wird geladen..." })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "4,5 Sterne" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "1 Stern" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Optionen anzeigen" })).toBeInTheDocument();

    const field = screen.getByRole("combobox", { name: "Fahrzeug" });
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "Boot" } });
    expect(screen.getByText("Keine Treffer")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Leeren" })).toBeInTheDocument();
  });
});
