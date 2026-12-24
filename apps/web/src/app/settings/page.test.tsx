import { expect, it, vi } from "vitest";
import { render, screen, userEvent, within } from "@/test";

vi.mock("next-intl/server", async () =>
  (await import("@/test/intl")).mockNextIntlServerWithCatalog(),
);

import { SettingsPageHeader } from "./SettingsPageHeader";

const SettingsHomePage = (await import("./page")).default;

it("offers each way out of the settings page as one named link", async () => {
  render(await SettingsPageHeader({ title: "Settings" }));
  const { container } = render((await SettingsHomePage()).props.children[1]);

  const visited: (string | null)[] = [];
  for (let stop = 0; stop < 4; stop++) {
    await userEvent.tab();
    visited.push(document.activeElement?.getAttribute("href") ?? null);
  }
  expect(visited).toEqual(["/", "/settings/offline", "/settings/preferences", "/settings/privacy"]);
  expect(screen.getByRole("link", { name: "Back to map" })).toBeInTheDocument();
  expect(within(container).getByRole("main")).toBeInTheDocument();
});
