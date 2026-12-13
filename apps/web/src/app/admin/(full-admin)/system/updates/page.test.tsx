import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

vi.mock("@/components/admin/settings/PlatformConfiguration", () => ({
  PlatformConfiguration: ({ scope }: { scope: string }) => <section>{`channel ${scope}`}</section>,
}));
vi.mock("@/components/admin/system/SystemMaintenance", () => ({
  SystemMaintenance: () => <section>maintenance</section>,
}));

const Page = (await import("./page")).default;

afterEach(cleanup);

describe("the Updates page", () => {
  it("shows the update status under its header, with no channel editor", () => {
    render(<Page />);
    expect(screen.getByRole("heading", { name: "Updates" })).toBeVisible();
    expect(
      screen.getByText("Check for OpenMapX releases and follow updates applied on the host"),
    ).toBeVisible();
    expect(screen.getByText("maintenance")).toBeVisible();
    expect(screen.queryByText(/^channel /)).toBeNull();
  });
});
