import type { CategoryPlace } from "@openmapx/core";
import de from "@openmapx/i18n/locales/de.json";
import { expect, it, vi } from "vitest";
import { screen } from "@/test";
import { renderWithIntl } from "@/test/intl";
import { PlaceResultRow } from "./PlaceResultRow";

vi.mock("@openmapx/integration-framework/react", () => ({
  useIntegrationRegistry: () => ({ findDataSource: () => undefined }),
}));

const row = (name: string, osmTags: Record<string, string>) =>
  renderWithIntl(
    <PlaceResultRow
      place={{ id: name, name, coordinates: [0, 0], osmTags } as CategoryPlace}
      onSelect={() => {}}
      distanceReference={null}
    />,
    { locale: "de", messages: de },
  );

it("names what a doctor treats, and shortens the long list of a hospital", async () => {
  await row("Praxis", { "healthcare:speciality": "internal;cardiology" });
  expect(screen.getByRole("button", { name: /Praxis/ })).toHaveTextContent(
    "Fachrichtung: Innere Medizin, Kardiologie",
  );
  await row("Klinik", {
    "healthcare:speciality": "surgery;cardiology;neurology;urology;radiology",
  });
  expect(screen.getByRole("button", { name: /Klinik/ })).toHaveTextContent(
    "Fachrichtung: Chirurgie, Kardiologie, Neurologie und 2 weitere",
  );
});
