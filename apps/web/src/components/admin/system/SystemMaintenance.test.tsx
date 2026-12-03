import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nth } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const systemStatus = {
  deployment: {
    dockerAvailable: true,
    composeRendered: true,
    hostControlConfigured: true,
    maintenanceReady: true,
  },
  release: {
    configuredSelector: "preview",
    currentReleaseId: "prebaseline",
    availableReleaseId: "v0.1.0-alpha.1",
    availableVersion: "0.1.0-alpha.1",
    availableDigest: "a".repeat(64),
  } as {
    configuredSelector: string;
    currentReleaseId: string;
    availableReleaseId: string;
    availableVersion: string;
    availableDigest: string;
    availableExtensionProtocols?: { platform: string; webPlatform: string };
    availableIncompatibleExtensions?: Array<{
      extensionId: string | null;
      kind: "service" | "integration";
      id: string;
      reason: "platform" | "webPlatform";
      required: string;
    }>;
  },
  images: [
    {
      id: "api",
      name: "OpenMapX API",
      image: "ghcr.io/openmapx/api:latest",
      containerState: "running",
      runningImageId: "sha256:old-image",
      localImageId: "sha256:new-image",
      updateAvailable: true,
      status: "update-available" as "update-available" | "up-to-date",
    },
    {
      id: "ops-agent",
      name: "Operations agent",
      image: "ghcr.io/openmapx/ops-agent:latest",
      containerState: "running",
      runningImageId: "sha256:agent",
      localImageId: "sha256:agent",
      updateAvailable: false,
      status: "up-to-date" as "up-to-date" | "update-available" | "unknown" | "not-running",
    },
  ],
};

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://api.test" }),
}));
vi.mock("../shared/AdminToast", () => ({ useAdminToast: () => vi.fn() }));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQuery: (options: { queryKey: unknown[] }) =>
    options.queryKey[1] === "system"
      ? {
          data: systemStatus,
          isError: false,
        }
      : { data: undefined, isError: false },
}));

afterEach(() => {
  cleanup();
  systemStatus.deployment.maintenanceReady = true;
  nth(systemStatus.images, 1).status = "up-to-date";
  nth(systemStatus.images, 1).updateAvailable = false;
  nth(systemStatus.images, 0).runningImageId = "sha256:old-image";
  nth(systemStatus.images, 0).localImageId = "sha256:new-image";
  nth(systemStatus.images, 0).updateAvailable = true;
  nth(systemStatus.images, 0).status = "update-available";
  systemStatus.release.currentReleaseId = "prebaseline";
  delete systemStatus.release.availableExtensionProtocols;
  delete systemStatus.release.availableIncompatibleExtensions;
});

describe("SystemMaintenance", () => {
  it("names the extensions the checked release cannot run and still offers the update", async () => {
    systemStatus.release.availableExtensionProtocols = { platform: "1.0", webPlatform: "2.0" };
    systemStatus.release.availableIncompatibleExtensions = [
      {
        extensionId: "maps",
        kind: "integration",
        id: "overlay",
        reason: "webPlatform",
        required: "1.0",
      },
      { extensionId: "maps", kind: "service", id: "tiles", reason: "platform", required: "1.0" },
      { extensionId: null, kind: "integration", id: "solo", reason: "platform", required: "1.0" },
    ];
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance />);
    expect(
      screen.getByText(
        "After this update, OpenMapX will disable 2 extensions that this release cannot run: maps, solo. Update or remove them first, or continue and re-enable them once compatible versions exist.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/cannot check your installed extensions/)).toBeNull();
    expect(screen.getByRole("button", { name: "Update OpenMapX" })).not.toBeDisabled();
  });

  it("says a checked release without extension versions cannot be checked in advance", async () => {
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance />);
    expect(
      screen.getByText(
        "This build does not say which extension versions it supports, so OpenMapX cannot check your installed extensions in advance. Extensions it cannot run are disabled after the update; nothing is deleted.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/will disable/)).toBeNull();
  });

  it("says nothing about extensions when the checked release can run all of them", async () => {
    systemStatus.release.availableExtensionProtocols = { platform: "1.0", webPlatform: "1.0" };
    systemStatus.release.availableIncompatibleExtensions = [];
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance />);
    expect(screen.queryByText(/will disable/)).toBeNull();
    expect(screen.queryByText(/cannot check your installed extensions/)).toBeNull();
  });

  it("renders staged image state and safe operator actions", async () => {
    const { SystemMaintenance } = await import("./SystemMaintenance");
    const markup = renderToStaticMarkup(<SystemMaintenance />);
    expect(markup).toContain("System maintenance");
    expect(markup).toContain("Configured channel: preview");
    expect(markup).toContain("v0.1.0-alpha.1");
    expect(markup).toContain("Check for updates");
    expect(markup).toContain("Update OpenMapX");
    expect(markup).toContain("Update available");
    expect(markup).toContain("1 update available");
    expect(markup).toContain("Deep diagnostics");
    expect(markup).toContain("Host-control readiness");
  });

  it("lets the update replace an outdated agent first", async () => {
    nth(systemStatus.images, 1).status = "update-available";
    nth(systemStatus.images, 1).updateAvailable = true;
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance />);
    expect(screen.getByRole("button", { name: "Update OpenMapX" })).not.toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("updates the operations agent");
    expect(screen.getByRole("alert")).not.toHaveTextContent("Host update required");
  });

  it.each(["unknown", "not-running"] as const)(
    "requires a host update when agent and helper readiness is %s",
    async (status) => {
      nth(systemStatus.images, 1).status = status;
      const { SystemMaintenance } = await import("./SystemMaintenance");
      render(<SystemMaintenance />);
      expect(screen.getByRole("button", { name: "Update OpenMapX" })).toBeDisabled();
      expect(screen.getByRole("alert")).toHaveTextContent("Host update required");
      expect(screen.getByRole("alert")).toHaveTextContent("Inspect Activity and host diagnostics");
      expect(screen.getByRole("alert")).not.toHaveTextContent("system update");
      expect(screen.getByRole("link", { name: "Host recovery guide" })).toHaveAttribute(
        "href",
        "https://docs.openmapx.org/install/upgrading/",
      );
      expect(screen.getByRole("button", { name: "Check for updates" })).not.toBeDisabled();
    },
  );

  it("blocks updates if the agent inspection is missing", async () => {
    const agent = nth(systemStatus.images, 1);
    systemStatus.images.splice(1, 1);
    try {
      const { SystemMaintenance } = await import("./SystemMaintenance");
      render(<SystemMaintenance />);
      expect(screen.getByRole("button", { name: "Update OpenMapX" })).toBeDisabled();
      expect(screen.getByRole("alert")).toHaveTextContent("could not be verified");
    } finally {
      systemStatus.images.push(agent);
    }
  });

  it("copies the host update commands", async () => {
    systemStatus.deployment.maintenanceReady = false;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance />);
    fireEvent.click(screen.getByRole("button", { name: "Copy commands" }));
    expect(writeText).toHaveBeenCalledWith(
      "pnpm openmapx compose release --check\npnpm openmapx system update --release-id RELEASE_ID --digest MANIFEST_SHA256 --session-file SESSION_FILE --receipt RECEIPT_FILE",
    );
  });

  it("allows application updates when agent and helper already match", async () => {
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance />);
    expect(screen.getByRole("button", { name: "Update OpenMapX" })).not.toBeDisabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not send a JSON content type for bodyless maintenance actions", async () => {
    const fetch = vi.fn(async (..._args: unknown[]) => Response.json({ ok: true, jobId: "job" }));
    vi.stubGlobal("fetch", fetch);
    const { createApiClient } = await import("@openmapx/core");
    const { checkAdminSystemUpdates } = await import("@openmapx/core/api-admin-sdk");
    try {
      await checkAdminSystemUpdates(undefined, {
        client: createApiClient({ baseUrl: "http://api.test", credentials: "include" }),
      });
      const init = fetch.mock.calls[0]?.[1] as RequestInit;
      expect(init.method).toBe("POST");
      expect(init.body).toBeUndefined();
      expect(new Headers(init.headers).has("content-type")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("disables application updates when every core image is current", async () => {
    nth(systemStatus.images, 0).runningImageId = "sha256:current-image";
    nth(systemStatus.images, 0).localImageId = "sha256:current-image";
    nth(systemStatus.images, 0).updateAvailable = false;
    nth(systemStatus.images, 0).status = "up-to-date";
    systemStatus.release.currentReleaseId = "v0.1.0-alpha.1";

    const { SystemMaintenance } = await import("./SystemMaintenance");
    const markup = renderToStaticMarkup(<SystemMaintenance />);

    expect(
      /<button[^>]*disabled=""[^>]*title="Check for a release with changes before updating"[^>]*>[\s\S]*?Update OpenMapX/.test(
        markup,
      ),
    ).toBe(true);
  });
});
