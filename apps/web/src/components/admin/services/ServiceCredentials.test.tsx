import type { AdminServiceCredentials } from "@openmapx/core/api-contracts";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));

const setCredential = vi.fn();
const deleteCredential = vi.fn();
const showToast = vi.fn();
const query: {
  isLoading: boolean;
  isError: boolean;
  data: AdminServiceCredentials;
} = {
  isLoading: false,
  isError: false,
  data: {
    serviceId: "dawarich-app",
    secretsConfigured: true,
    credentials: [
      {
        key: "OIDC_CLIENT_SECRET",
        title: "OpenMapX OIDC client secret",
        updatedBy: null,
        source: "vault" as const,
        managedBy: "dawarich-provisioning" as const,
      },
    ],
  },
};

vi.mock("@/hooks/useServices", () => ({
  useServiceCredentials: () => query,
  useSetServiceCredential: () => ({ mutateAsync: setCredential, isPending: false, reset: vi.fn() }),
  useDeleteServiceCredential: () => ({ mutateAsync: deleteCredential, isPending: false }),
}));

vi.mock("../shared/AdminToast", () => ({ useAdminToast: () => showToast }));

import { ServiceCredentials } from "./ServiceCredentials";

describe("ServiceCredentials", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    query.data = {
      serviceId: "dawarich-app",
      secretsConfigured: true,
      credentials: [
        {
          key: "OIDC_CLIENT_SECRET",
          title: "OpenMapX OIDC client secret",
          updatedBy: null,
          source: "vault",
          managedBy: "dawarich-provisioning",
        },
      ],
    };
  });

  it("shows managed ownership without generic set, rotate, or remove controls", () => {
    render(<ServiceCredentials serviceId="dawarich-app" />);

    expect(screen.getByText("Managed")).toBeInTheDocument();
    expect(screen.getByText(/Managed Dawarich setup owns this credential/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rotate" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
  });

  it("says a credential an extension setting manages is set when the extension is installed or updated", () => {
    query.data = {
      serviceId: "openconditions-ingest",
      secretsConfigured: true,
      credentials: [
        {
          key: "RELAY_TOKEN",
          title: "Relay token",
          updatedBy: null,
          source: "extension",
          ownership: {
            source: "extension",
            writable: false,
            secret: true,
            adoption: "direct",
            reason: "managed_workflow",
          },
        },
      ],
    };
    render(<ServiceCredentials serviceId="openconditions-ingest" />);

    expect(screen.getByText("extension setting")).toBeInTheDocument();
    expect(screen.queryByText("Not set")).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Set by an extension setting, not in this form: its value is set when the extension is installed or updated.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rotate" })).not.toBeInTheDocument();
  });

  it("preserves generic credential controls for non-managed services", () => {
    query.data = {
      serviceId: "openconditions-ingest",
      secretsConfigured: true,
      credentials: [
        {
          key: "NY_511_API_KEY",
          title: "511NY API key",
          updatedBy: null,
          source: "missing",
          managedBy: undefined,
        },
      ],
    };
    render(<ServiceCredentials serviceId="openconditions-ingest" />);

    fireEvent.click(screen.getByRole("button", { name: "Set" }));
    expect(screen.getByLabelText("Value")).toHaveAttribute("type", "password");
  });
});
