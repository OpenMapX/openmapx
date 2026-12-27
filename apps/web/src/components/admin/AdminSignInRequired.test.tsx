import { expect, it, vi } from "vitest";
import { render, screen } from "@/test";
import { adminTestHistory } from "@/test/adminNavigation";
import { AdminSignInRequired } from "./AdminSignInRequired";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("next/navigation", async () => ({
  ...(await import("@/test/adminNavigation")).adminNavigationMock,
}));

it("says which sign-in is missing and returns to the page after it", () => {
  adminTestHistory.push("/admin/activity?tab=jobs&job=7");
  render(<AdminSignInRequired />);
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Second factor required");
  expect(screen.getByText(/sign in again with your password and second factor/)).toBeVisible();
  expect(screen.getByRole("link", { name: "Sign in again" })).toHaveAttribute(
    "href",
    "/auth/confirm?return=%2Fadmin%2Factivity%3Ftab%3Djobs%26job%3D7",
  );
});
