import type { Place } from "@openmapx/core";
import messages from "@openmapx/i18n/locales/de.json";
import { screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { renderWithIntl } from "@/test/intl";
import { PlaceVisitSummary } from "./PlaceVisitSummary";
import { usePlaceFactLabel } from "./usePlaceFactLabel";

const german = { locale: "de", messages };
const show = (place: Partial<Pick<Place, "name" | "category" | "categoryLabel">>) =>
  renderWithIntl(<PlaceVisitSummary place={{ name: "Example", ...place }} />, german);

it("shows the category in the app's language", async () => {
  await show({ category: "Supermarket", categoryLabel: "Supermarkt" });
  expect(screen.getByTestId("place-visit-summary")).toHaveTextContent("Supermarkt");
});

it("does not repeat the kind that a place without a name has as its title", async () => {
  await show({ name: "Briefkasten", category: "Post Box", categoryLabel: "Briefkasten" });
  expect(screen.queryByTestId("place-visit-summary")).not.toBeInTheDocument();
});

it("translates the kind of a place without a category and keeps other categories", async () => {
  const view = await show({ category: "Address" });
  expect(screen.getByTestId("place-visit-summary")).toHaveTextContent("Adresse");
  view.unmount();
  await show({ category: "Webcam" });
  expect(screen.getByTestId("place-visit-summary")).toHaveTextContent("Webcam");
});

it("translates the labels of known facts only", async () => {
  function Labels() {
    const label = usePlaceFactLabel();
    return <p>{[label("Opened"), label("Track gauge")].join(", ")}</p>;
  }
  await renderWithIntl(<Labels />, german);
  expect(screen.getByText("Eröffnet, Track gauge")).toBeInTheDocument();
});
