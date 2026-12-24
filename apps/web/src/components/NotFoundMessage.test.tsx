import { expect, it, vi } from "vitest";
import { render, screen } from "@/test";
import { NotFoundMessage } from "./NotFoundMessage";

vi.mock("next-intl/server", async () =>
  (await import("@/test/intl")).mockNextIntlServerWithCatalog(),
);

it("tells a wrong address from a share link that ended, and leads to the map", async () => {
  const { unmount } = render(await NotFoundMessage({}));
  expect(screen.getByRole("heading", { name: "Page not found" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open the map" })).toHaveAttribute("href", "/");
  unmount();

  render(await NotFoundMessage({ share: true }));
  expect(screen.getByRole("heading", { name: "This link does not work" })).toBeInTheDocument();
});
