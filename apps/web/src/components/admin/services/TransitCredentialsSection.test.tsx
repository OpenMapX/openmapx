import { expect, it, vi } from "vitest";
import { render, screen } from "@/test";
import { TransitCredentialsSection } from "./TransitCredentialsSection";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
it("directs operators to the host without asking for keys", () => {
  render(<TransitCredentialsSection />);
  expect(screen.getByText("openmapx data generate-api-keys")).toBeInTheDocument();
  expect(screen.getByText("openmapx data generate-api-keys --proposal <id>")).toBeInTheDocument();
  expect(
    screen.getByText("infra/docker/secrets/transitous-api-keys/api-keys.json"),
  ).toBeInTheDocument();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});
