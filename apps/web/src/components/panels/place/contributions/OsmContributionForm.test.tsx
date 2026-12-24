import type { OsmContributionContext, OsmEditableField } from "@openmapx/core";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useReducer } from "react";
import { expect, it, vi } from "vitest";
import { OsmContributionForm } from "./OsmContributionForm";
import {
  hasDraftErrors,
  initialOsmContributionState,
  osmContributionReducer,
  selectedChanges,
} from "./osmContributionDraft";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const NAME: OsmEditableField = {
  kind: "text",
  field: "name",
  label: "Name",
  currentValue: "Café Central",
  maxCodePoints: 255,
  enabled: true,
};
const ADDRESS: OsmEditableField = {
  kind: "address",
  field: "address",
  label: "Address",
  entries: [
    { key: "street", label: "Street", currentValue: "Hauptstraße" },
    { key: "houseNumber", label: "House number", currentValue: "1" },
  ],
  enabled: true,
};

function Harness({ field }: { field: OsmEditableField }) {
  const context: OsmContributionContext = {
    ref: { type: "node", id: 12 },
    version: 4,
    geometry: "point",
    center: { lat: 52.5, lon: 13.4 },
    displayName: "Café Central",
    currentPreset: { status: "matched", presetId: "amenity/cafe", name: "Cafe" },
    fields: [field],
    advancedEditorUrl: "https://www.openstreetmap.org/edit?editor=id&node=12",
    elementUrl: "https://www.openstreetmap.org/node/12",
    fetchedAt: "2026-08-10T09:00:00.000Z",
  };
  const [state, dispatch] = useReducer(osmContributionReducer, undefined, () =>
    [
      { type: "open", intent: "edit" } as const,
      { type: "contextLoaded", context } as const,
      { type: "selectField", field: field.field } as const,
    ].reduce(osmContributionReducer, initialOsmContributionState),
  );
  if (state.step !== "edit") return null;
  return (
    <>
      <OsmContributionForm
        context={state.context}
        draft={state.draft}
        locale="en"
        dispatch={dispatch}
      />
      <output data-testid="changes">{JSON.stringify(selectedChanges(state.draft))}</output>
      <output data-testid="blocked">{String(hasDraftErrors(state.draft))}</output>
    </>
  );
}

it("shows the live value again after a removal is undone", async () => {
  render(<Harness field={NAME} />);
  const name = screen.getByLabelText("Name");
  await userEvent.type(name, " Nord");
  expect(name).toHaveValue("Café Central Nord");

  await userEvent.click(screen.getByText("osmContributions.removeValue"));
  await userEvent.click(screen.getByText("osmContributions.undoRemove"));

  expect(name).toHaveValue("Café Central");
  expect(screen.getByTestId("changes")).toHaveTextContent("[]");
});

it("shows an address error at its own part until that part is removed", async () => {
  render(<Harness field={ADDRESS} />);
  const street = screen.getByLabelText("Street");
  const houseNumber = screen.getByLabelText("House number");

  await userEvent.clear(street);
  await userEvent.type(houseNumber, "a");
  expect(street).toBeInvalid();
  expect(houseNumber).toBeValid();
  expect(screen.getByTestId("blocked")).toHaveTextContent("true");

  const streetField = street.closest("fieldset")?.querySelector("div > div") as HTMLElement;
  await userEvent.click(within(streetField).getByText("osmContributions.removeValue"));

  expect(street).toBeValid();
  expect(screen.getByTestId("blocked")).toHaveTextContent("false");
  expect(JSON.parse(screen.getByTestId("changes").textContent ?? "")).toEqual([
    {
      field: "address",
      action: "patch",
      value: { street: { action: "remove" }, houseNumber: { action: "set", value: "1a" } },
    },
  ]);
});
