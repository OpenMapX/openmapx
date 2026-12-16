import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));

vi.mock("@/hooks/useServices", () => ({
  useServiceCredentials: () => ({
    data: {
      serviceId: "dawarich-app",
      credentials: [
        {
          key: "OIDC_CLIENT_SECRET",
          title: "OpenMapX OIDC client secret",
          envVar: "SERVICE_DAWARICH_APP_OIDC_CLIENT_SECRET",
        },
        {
          key: "TOKEN",
          title: "Managed token",
          envVar: "SERVICE_DAWARICH_APP_TOKEN",
          ownership: { source: "extension" },
        },
      ],
    },
  }),
}));

import { ServiceCredentials } from "./ServiceCredentials";

it("names only operator-owned variables and provides no secret input", () => {
  render(<ServiceCredentials serviceId="dawarich-app" />);
  expect(screen.getByText("SERVICE_DAWARICH_APP_OIDC_CLIENT_SECRET")).toBeInTheDocument();
  expect(
    screen.getByText("openmapx services update dawarich-app dawarich-sidekiq"),
  ).toBeInTheDocument();
  expect(screen.queryByText("SERVICE_DAWARICH_APP_TOKEN")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});
