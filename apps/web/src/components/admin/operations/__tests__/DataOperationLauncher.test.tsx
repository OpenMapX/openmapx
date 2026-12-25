// @vitest-environment jsdom

import de from "@openmapx/i18n/locales/de.json";
import { expect, it, vi } from "vitest";
import { createQueryWrapper, renderWithIntl, screen, userEvent, within } from "@/test";

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://api.test" }),
}));

import { AdminJobEffectsProvider } from "@/lib/admin/adminJobEffects";
import { AdminToastProvider } from "../../shared/AdminToast";
import type { AdminOperationContract } from "../adminOperationsApi";
import { DataOperationLauncher } from "../DataOperationLauncher";

const clean: AdminOperationContract = {
  id: "clean",
  version: 1,
  group: "osm",
  title: "Cleanup Data",
  description: "Removes data files.",
  risk: "destructive",
  confirmation: { title: "Confirm data cleanup", message: "This removes local data files." },
  fields: [
    {
      name: "target",
      label: "Target",
      kind: "select",
      options: ["all", "osm"].map((value) => ({ value, label: value })),
      helpText: "Data type to remove, or all.",
      required: true,
    },
    { name: "scope", label: "Scope", kind: "text", helpText: "Added by a newer server." },
  ],
  defaults: { target: "osm", scope: "" },
};
vi.stubGlobal("fetch", async (input: string) => {
  const { pathname } = new URL(input);
  if (pathname.endsWith("/operations")) return Response.json({ operations: [clean] });
  if (pathname.endsWith("/clean/preview"))
    return Response.json({
      ok: true,
      input: { target: "osm" },
      preview: ["Remove local data files for target osm"],
      risk: "destructive",
      confirmation: clean.confirmation,
    });
  return Response.json({ error: "No fixture" }, { status: 404 });
});

it("words an operation in the app's language and keeps the server's text for the rest", async () => {
  const Query = createQueryWrapper();
  await renderWithIntl(
    <Query>
      <AdminToastProvider>
        <AdminJobEffectsProvider>
          <DataOperationLauncher operationIds={["clean"]} />
        </AdminJobEffectsProvider>
      </AdminToastProvider>
    </Query>,
    { locale: "de", messages: de },
  );
  await userEvent.click(await screen.findByRole("button", { name: "Datenbereinigung" }));
  expect(screen.getByText(/^Entfernt heruntergeladene und erzeugte Dateien/)).toBeTruthy();
  expect(screen.getByRole("combobox", { name: /^Datenart/ })).toBeTruthy();
  expect(screen.getByText("Zu entfernende Datenart oder „all“ für alle.")).toBeTruthy();
  expect(screen.getByLabelText("Scope")).toBeTruthy();
  expect(screen.getByText("Added by a newer server.")).toBeTruthy();

  await userEvent.click(screen.getByRole("button", { name: "Datenbereinigung einreihen" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText("Datenbereinigung bestätigen")).toBeTruthy();
  expect(dialog.getByText(/^Lokale Dateien der Datenart osm entfernen\./)).toBeTruthy();
});
