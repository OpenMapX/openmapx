import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  status: null as Record<string, unknown> | null,
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: () => ({ mutate: mocks.mutate, isPending: false }),
  useQuery: (options: { queryKey: unknown[] }) =>
    options.queryKey[1] === "system"
      ? {
          data: mocks.status ?? systemStatus,
          isError: false,
        }
      : { data: undefined, isError: false },
}));

/** Answers the status query with the fixture plus these fields; `release` is merged. */
function status(overrides: Record<string, unknown> & { release?: Record<string, unknown> }) {
  mocks.status = {
    ...systemStatus,
    update: null,
    drift: { count: 0 },
    environmentChanged: false,
    lastCheck: null,
    nextCheckAt: null,
    ...overrides,
    release: { ...systemStatus.release, ...overrides.release },
  };
}

afterEach(() => {
  cleanup();
  mocks.status = null;
  mocks.mutate.mockClear();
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
        "After this update, OpenMapX will disable 2 extensions that this release cannot run: maps, solo. Update or remove them first, or continue and update them once compatible versions exist.",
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
    expect(markup).not.toContain("Run diagnostics");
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
      expect(screen.getByRole("alert")).toHaveTextContent("Inspect Activity and the Health page");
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
      "openmapx compose release --check\nopenmapx update apply --release-id RELEASE_ID --digest MANIFEST_SHA256 --session-file SESSION_FILE --receipt RECEIPT_FILE",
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

describe("the Updates page", () => {
  const openPartial = {
    updateId: "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f",
    open: true,
    outcome: "partial",
    phase: "replacing",
    fromRelease: "1.0.0",
    toRelease: "1.1.0",
    failedService: "api",
    message: "api did not become healthy",
    backup: { name: "pre-update-1", createdAt: "2026-12-01T04:23:00.000Z" },
  };

  it("shows only the outcome, finish and return while an update is open", async () => {
    status({ update: openPartial });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(
      await screen.findByText(
        "The update stopped after the database migration. Finish it, or return to 1.0.0 with the backup pre-update-1.",
      ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Finish update" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Return to 1.0.0" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Update OpenMapX" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull();
    expect(screen.queryByText(/Configured channel/)).toBeNull();
  });

  it("asks for confirmation, without a typed phrase, before finishing the open update it names", async () => {
    const user = userEvent.setup();
    status({ update: openPartial });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    await user.click(screen.getByRole("button", { name: "Finish update" }));
    expect(mocks.mutate).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByText(
        "This continues the update to 1.1.0: it migrates the database if needed and replaces the affected services. Running data jobs are interrupted.",
      ),
    ).toBeVisible();
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Finish update" }));
    expect(mocks.mutate).toHaveBeenCalledWith({
      path: "updates/finish",
      updateId: openPartial.updateId,
      label: "Update finish",
    });
  });

  it("closes the finish confirmation on cancel without finishing", async () => {
    const user = userEvent.setup();
    status({ update: openPartial });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    await user.click(screen.getByRole("button", { name: "Finish update" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it("requires the typed confirmation and names the backup time before reverting", async () => {
    const user = userEvent.setup();
    status({ update: openPartial, revertEnvironmentChanged: false });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    await user.click(await screen.findByRole("button", { name: "Return to 1.0.0" }));
    expect(
      screen.getByText(
        "The database returns to 2026-12-01T04:23:00.000Z. Everything written after that is lost.",
      ),
    ).toBeVisible();
    expect(screen.getByText("This restores the pre-update backup pre-update-1.")).toBeVisible();
    expect(screen.queryByText(/has changed since this configuration was applied/)).toBeNull();
    expect(screen.queryByText(/could not be compared/)).toBeNull();
    expect(screen.getByRole("button", { name: "Return to 1.0.0" })).toBeDisabled();
    await user.type(screen.getByRole("textbox"), "REVERT OPENMAPX");
    expect(screen.getByRole("button", { name: "Return to 1.0.0" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Return to 1.0.0" }));
    expect(mocks.mutate).toHaveBeenCalledWith({
      path: "updates/revert",
      updateId: openPartial.updateId,
      label: "Return to the previous release",
    });
  });

  it("warns in the return dialog that .env differs from the configuration it returns to", async () => {
    const user = userEvent.setup();
    // The current configuration recorded today's .env; the earlier one did not.
    status({
      update: openPartial,
      environmentChanged: false,
      revertEnvironmentChanged: true,
      revertVariableNames: { added: ["NEW_VAR"], removed: ["OLD_VAR"] },
    });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    await user.click(screen.getByRole("button", { name: "Return to 1.0.0" }));
    expect(screen.getByText("Added: NEW_VAR")).toBeVisible();
    expect(screen.getByText("Removed: OLD_VAR")).toBeVisible();
    expect(
      screen.getByText(
        ".env has changed since this configuration was applied. The services will start with today's .env.",
      ),
    ).toBeVisible();
  });

  it("says the return dialog's .env comparison could not be made, never that .env is unchanged", async () => {
    const user = userEvent.setup();
    status({ update: openPartial, environmentChanged: false, revertEnvironmentChanged: null });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    await user.click(screen.getByRole("button", { name: "Return to 1.0.0" }));
    expect(screen.getByText(".env could not be compared")).toBeVisible();
    expect(
      screen.getByText(
        "Whether .env has changed since this configuration was applied could not be compared. The services will start with today's .env.",
      ),
    ).toBeVisible();
  });

  it("shows the running release's version and when it was created", async () => {
    status({
      release: { currentVersion: "1.2.0", currentCreatedAt: "2026-11-01T00:00:00.000Z" },
    });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByText("Current release (pinned): 1.2.0")).toBeVisible();
    expect(screen.getByText(/^Created .+/)).toBeVisible();
  });

  it("shows a running main build by its release and short source revision", async () => {
    status({
      release: { currentReleaseId: "main-20261101", currentSourceRevision: "a".repeat(40) },
    });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(
      screen.getByText("Current release (pinned): main-20261101, build of aaaaaaa"),
    ).toBeVisible();
    expect(screen.queryByText(/^Created /)).toBeNull();
  });

  it("offers no return for an open update without a backup, and reads an outcome-less one as unknown", async () => {
    status({ update: { ...openPartial, outcome: null, backup: null } });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The update's outcome is unknown. Run openmapx update status on the host.",
    );
    expect(screen.getByRole("button", { name: "Return to 1.0.0" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Finish update" })).toBeEnabled();
    expect(
      screen.getByText("No pre-update backup was taken, so the update can only be finished."),
    ).toBeVisible();
  });

  it("names held finish or return operations of the open update", async () => {
    status({
      update: openPartial,
      heldRoots: [
        {
          leaseId: "33333333-3333-4333-8333-333333333333",
          reason: "attempts_unreadable",
          since: "2026-12-08T10:00:00.000Z",
        },
      ],
    });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByText(/1 finish or return operation is held/)).toHaveTextContent(
      "Run openmapx update status on the host.",
    );
  });

  it("says a slower channel keeps the running release", async () => {
    status({
      release: {
        relation: "older",
        currentVersion: "1.2.0",
        configuredSelector: "stable",
        refusal: { code: "older", message: "1.1.0 is older than the running 1.2.0." },
      },
    });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(
      await screen.findByText(
        "Your instance runs 1.2.0. The stable channel offers an older release, so this instance stays on 1.2.0 and takes the first stable release that is newer.",
      ),
    ).toBeVisible();
    expect(screen.queryByText("1.1.0 is older than the running 1.2.0.")).toBeNull();
  });

  it.each([
    ["promoted", "Running 1.4.0-rc.2, published as 1.4.0"],
    ["rebuild", "Rebuild of the same source (security refresh)"],
  ])("describes a %s candidate", async (relation, text) => {
    status({ release: { relation, currentVersion: "1.4.0-rc.2", availableVersion: "1.4.0" } });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByText(text)).toBeVisible();
  });

  it("shows the refusal of a candidate that cannot be applied", async () => {
    status({
      release: {
        relation: "newer",
        refusal: { code: "below_floor", message: "1.6.0 cannot be applied to 1.2.0." },
      },
    });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByText("1.6.0 cannot be applied to 1.2.0.")).toBeVisible();
  });

  it("links the published notes of every release in between", async () => {
    status({ release: { configuredSelector: "stable", availableReleases: ["1.1.0", "1.2.0"] } });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect((await screen.findAllByRole("link")).map((l) => l.getAttribute("href"))).toEqual(
      expect.arrayContaining([
        "https://github.com/openmapx/openmapx/releases/tag/v1.1.0",
        "https://github.com/openmapx/openmapx/releases/tag/v1.2.0",
      ]),
    );
  });

  it("links a main build to the changes since the running build", async () => {
    status({
      release: {
        configuredSelector: "main",
        availableSourceRevision: "b".repeat(40),
        currentSourceRevision: "a".repeat(40),
      },
    });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByRole("link", { name: "Development build of bbbbbbb" })).toHaveAttribute(
      "href",
      `https://github.com/openmapx/openmapx/compare/${"a".repeat(40)}...${"b".repeat(40)}`,
    );
  });

  it("shows the impact chips, unknown impacts as written, and the migration warning", async () => {
    status({
      release: {
        availableImpacts: ["breaking", "migration", "security", "operator-action", "later-impact"],
        migratesDatabase: true,
      },
    });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    const impacts = screen.getByRole("list", { name: "Impacts of this update" });
    expect(
      [...impacts.querySelectorAll('[role="listitem"]')].map((item) => item.textContent),
    ).toEqual(["Breaking", "Database migration", "Security", "Action required", "later-impact"]);
    expect(
      screen.getByText(
        "This update migrates the database. The pre-update backup is the only way back.",
      ),
    ).toBeVisible();
  });

  it("shows the drift count with Apply and the env-changed line", async () => {
    status({ drift: { count: 2 }, environmentChanged: true });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(await screen.findByText("2 services differ from their configuration")).toBeVisible();
    expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled();
    expect(screen.getByText(".env changed since the last apply")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(mocks.mutate).toHaveBeenCalledWith({ path: "converge", label: "Configuration apply" });
  });

  it("offers no Apply without drift", async () => {
    status({ drift: { count: 0 } });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    expect(screen.queryByText(".env changed since the last apply")).toBeNull();
  });

  it("names a service the PostgreSQL guard holds", async () => {
    status({
      engineHolds: [
        { serviceId: "postgis", imageMajor: 19, foundMajors: [18], heldImage: "postgis:18" },
      ],
    });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(
      screen.getByText(
        "postgis stays on postgis:18: its volume holds PostgreSQL 18, and the new image needs PostgreSQL 19.",
      ),
    ).toBeVisible();
  });

  it("shows the last and next check, the last success and the last failure while a check runs", async () => {
    status({
      lastCheck: {
        at: "2026-12-08T05:00:00.000Z",
        outcome: "checking",
        lastSuccessAt: "2026-12-07T05:00:00.000Z",
        error: "The registry did not answer",
      },
      nextCheckAt: "2026-12-09T05:30:00.000Z",
    });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByText(/^Last check: .+, checking now$/)).toBeVisible();
    expect(screen.getByText(/^Last success: .+/)).not.toHaveTextContent("never");
    expect(screen.getByText("Last failure: The registry did not answer")).toBeVisible();
    expect(screen.getByText(/^Next check: .+/)).not.toHaveTextContent("off");
  });

  it("says when automatic checks are off, no check ran, or the check's record cannot be read", async () => {
    status({ lastCheck: null, nextCheckAt: null });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    const view = render(<SystemMaintenance section="updates" />);
    expect(screen.getByText("Last check: none yet")).toBeVisible();
    expect(screen.getByText("Next check: automatic checks are off")).toBeVisible();
    view.unmount();
    status({ lastCheck: null, lastCheckUnreadable: true, nextCheckAt: null });
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByText("Last check: its record cannot be read")).toBeVisible();
    expect(screen.getByText("Next check: unknown")).toBeVisible();
  });

  it("says the update state cannot be read, never that there is no update, and holds the update back", async () => {
    status({ update: null, lastUpdateUnreadable: true });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByText("The update state cannot be read")).toBeVisible();
    expect(screen.getByText(/OpenMapX cannot tell whether an update is open/)).toHaveTextContent(
      "Run openmapx update status on the host before updating.",
    );
    expect(screen.getByRole("button", { name: "Update OpenMapX" })).toBeDisabled();
    expect(screen.queryByText(/no update/i)).toBeNull();
  });

  it("lists the steps of a running update with their state", async () => {
    status({ update: { ...openPartial, open: false, outcome: null, phase: "migrating" } });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByText("Updating from 1.0.0 to 1.1.0")).toBeVisible();
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(
      expect.arrayContaining([
        "Verify the downloaded images: done",
        "Render and commit the configuration: done",
        "Migrate the database: in progress",
        "Replace the services: waiting",
        "Watch the new services: waiting",
      ]),
    );
    expect(screen.getByRole("button", { name: "Update OpenMapX" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Check for updates" })).toBeDisabled();
  });

  it("names a step it has no place for", async () => {
    status({ update: { ...openPartial, open: false, outcome: null, phase: "resolving" } });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByText("Current step: continuing the interrupted update")).toBeVisible();
  });

  it.each([
    ["revert-engines", "recreating the services outside the release"],
    ["revert-restore", "restoring the database from the backup"],
    ["revert-restored", "database restored"],
    ["revert-release-services", "recreating the services of the release"],
    ["revert-start", "starting the services that are not running"],
  ])("names the revert step %s", async (phase, words) => {
    status({ update: { ...openPartial, open: false, outcome: null, phase } });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByText(`Current step: ${words}`)).toBeVisible();
  });

  it("shows a step it has no words for as the updater names it", async () => {
    status({ update: { ...openPartial, open: false, outcome: null, phase: "future-step" } });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByText("Current step: future-step")).toBeVisible();
  });

  it.each([
    [{ outcome: "committed" }, "Updated to 1.1.0."],
    [
      { outcome: "contained", message: "an image was missing." },
      "The update did not change any service: an image was missing. 1.0.0 is still running.",
    ],
    [{ outcome: "rolled_back" }, "The update failed at api; 1.0.0 was restored automatically."],
    [{ outcome: "reverted" }, "1.0.0 was restored from the backup of 2026-12-01T04:23:00.000Z."],
  ])("shows the outcome banner after the update: %o", async (fields, text) => {
    status({ update: { ...openPartial, open: false, ...fields } });
    const { SystemMaintenance } = await import("./SystemMaintenance");
    render(<SystemMaintenance section="updates" />);
    expect(screen.getByText(text)).toBeVisible();
    expect(screen.getByRole("button", { name: "Check for updates" })).toBeEnabled();
  });
});
