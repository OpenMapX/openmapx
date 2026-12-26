import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminJobEffectsProvider } from "@/lib/admin/adminJobEffects";
import {
  act,
  cleanup,
  createTestQueryClient,
  fireEvent,
  nth,
  render,
  screen,
  waitFor,
  within,
} from "@/test";
import { catalogEntry, deferred, installed } from "@/test/extensionAdmin";
import { AdminToastProvider } from "../shared/AdminToast";
import { EXTENSION_HOST_COMMANDS } from "./ExtensionHostCommands";
import { ExtensionStorePage } from "./ExtensionStorePage";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
const settingsDialog = vi.hoisted(() => ({
  props: [] as { extensionId: string; extensionName: string; open: boolean }[],
}));
vi.mock("./ExtensionSettingsDialog", () => ({
  ExtensionSettingsDialog: (props: {
    extensionId: string;
    extensionName: string;
    open: boolean;
  }) => {
    settingsDialog.props.push(props);
    return props.open ? (
      <div role="dialog" aria-label={`Settings dialog ${props.extensionId}`} />
    ) : null;
  },
}));

let apiUrl = "http://admin.test";
vi.mock("@/integration-api/runtime/EnvProvider", () => ({ useEnv: () => ({ apiUrl }) }));
const caches: ReturnType<typeof createTestQueryClient>[] = [];
let calls: { url: URL; init: RequestInit }[] = [];
let intercept: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined;
function mount() {
  const qc = createTestQueryClient();
  qc.setDefaultOptions({ queries: { retry: false, gcTime: Infinity } });
  caches.push(qc);
  const view = (visible = true) => (
    <QueryClientProvider client={qc}>
      <AdminJobEffectsProvider>
        <AdminToastProvider>{visible && <ExtensionStorePage />}</AdminToastProvider>
      </AdminJobEffectsProvider>
    </QueryClientProvider>
  );
  return { qc, view, ...render(view()) };
}
function catalogList(overrides: Record<string, unknown> = {}) {
  return {
    entries: [catalogEntry()],
    total: 1,
    revocationDataStale: false,
    catalogSource: { mode: "latest", read: "latest" },
    revocationCheckedAt: null,
    revocationCheckEnabled: true,
    ...overrides,
  };
}
beforeEach(() => {
  apiUrl = "http://admin.test";
  calls = [];
  intercept = () => undefined;
  settingsDialog.props = [];
  vi.stubGlobal("fetch", (raw: string, init: RequestInit) => {
    const url = new URL(raw, window.location.origin);
    calls.push({ url, init });
    const result = intercept(url, init);
    if (result) return result;
    const path = url.pathname;
    if (path.endsWith("/catalog")) return Response.json(catalogList());
    if (path.endsWith("/installed")) return Response.json({ extensions: [installed()] });
    if (path.endsWith("/retained")) return Response.json({ retained: [] });
    if (path.endsWith("/sources"))
      return Response.json(
        init.method && init.method !== "GET"
          ? { ok: true }
          : {
              sources: [
                { url: "https://catalog.test/index.json", label: "Default index", isDefault: true },
                { url: "https://custom.test/index.json", label: "Custom index", isDefault: false },
              ],
            },
      );
    if (path.endsWith("/refresh-catalog")) return Response.json({ entries: 1, warnings: [] });
    return Response.json({ error: "Unexpected request in test" }, { status: 500 });
  });
});
afterEach(() => {
  cleanup();
  for (const qc of caches.splice(0)) qc.clear();
  vi.unstubAllGlobals();
});

const KEY = "a".repeat(64);
const FIXED_COMMANDS: readonly string[] = Object.values(EXTENSION_HOST_COMMANDS);
const callsTo = (suffix: string, method = "POST") =>
  calls.filter((c) => c.url.pathname.endsWith(suffix) && c.init.method === method);
const bodyOf = (call: { init: RequestInit }) => JSON.parse(String(call.init.body));
/** Every request that is not a read: this page reads, except for sources and pre-releases. */
const writes = () => calls.filter((c) => (c.init.method ?? "GET") !== "GET");
const row = (name: string) => screen.getByRole("row", { name: new RegExp(name) });
/** Every host command shown, as its text. */
const shownCommands = (container: HTMLElement = document.body) =>
  Array.from(container.querySelectorAll("pre")).map((pre) => pre.textContent ?? "");
async function openInstalled(extensions: unknown[]) {
  const previous = intercept;
  intercept = (u, i) =>
    u.pathname.endsWith("/installed") ? Response.json({ extensions }) : previous(u, i);
  mount();
  fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
}
/** Opens the host commands of the named row and returns their dialog. */
async function hostCommandsOf(name: string) {
  const found = await screen.findByRole("row", { name: (text) => text.includes(name) });
  fireEvent.click(within(found).getByRole("button", { name: `Host commands for ${name}` }));
  return screen.findByRole("dialog", { name: `Manage ${name} on the host` });
}
const step = (dialog: HTMLElement, name: string) => within(dialog).queryByRole("region", { name });

describe("browsing the catalogue", () => {
  it("explains installing on the host with fixed commands and offers no install control", async () => {
    mount();
    await screen.findByText("Demo extension");
    expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Install from URL/ })).toBeNull();
    expect(screen.queryByRole("textbox", { name: /extension\.json URL/ })).toBeNull();
    expect(screen.getByText("ID: demo")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Install an extension on the host"));
    expect(shownCommands()).toEqual([
      "openmapx ext preview <id-or-url>",
      "openmapx ext install <id-or-url> --confirmation <fingerprint>",
    ]);
    expect(screen.getByText(/Direct installs are treated as/)).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "How to manage extensions on the host" }),
    ).toHaveAttribute(
      "href",
      "https://docs.openmapx.org/administration/community-extensions/#use-the-cli",
    );
    expect(writes()).toEqual([]);
  });

  it("inspects the selected package with its trust and fixed preview instructions", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "View details for Demo extension" }));
    const dialog = await screen.findByRole("dialog", { name: "Demo extension" });
    expect(within(dialog).getByText("ID: demo")).toBeVisible();
    expect(within(dialog).getByRole("img", { name: "Verified" })).toBeVisible();
    fireEvent.click(within(dialog).getByText("Install an extension on the host"));
    expect(shownCommands(dialog)).toEqual([
      EXTENSION_HOST_COMMANDS.preview,
      EXTENSION_HOST_COMMANDS.install,
    ]);
    expect(writes()).toEqual([]);
  });

  it("shows whether a catalogue entry is installed or has an update, as status only", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/catalog")
        ? Response.json(
            catalogList({
              entries: [
                catalogEntry({ id: "a", name: "Current", installed: true, installedVersion: "1" }),
                catalogEntry({
                  id: "b",
                  name: "Behind",
                  installed: true,
                  installedVersion: "1",
                  hasUpdate: true,
                }),
              ],
              total: 2,
            }),
          )
        : undefined;
    mount();
    expect(await screen.findByText("Installed, update available")).toBeInTheDocument();
    expect(screen.getAllByText("Installed").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /^Installed/ })).toBeNull();
  });

  it("flags an installed version an advisory covers, on Browse and Installed", async () => {
    const advisory = { reason: "Fixed in 2", maxVersion: "1.5.0" };
    intercept = (u) => {
      if (u.pathname.endsWith("/installed"))
        return Response.json({ extensions: [installed({ critical: advisory })] });
      if (u.pathname.endsWith("/catalog"))
        return Response.json(
          catalogList({
            entries: [
              catalogEntry({
                installed: true,
                installedVersion: "1",
                installedCritical: advisory,
                status: "revoked",
              }),
            ],
          }),
        );
      return undefined;
    };
    mount();
    const message = "The installed version is affected by a security advisory: Fixed in 2";
    expect(await screen.findByText(message)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    expect(await screen.findByText("Security advisory: Fixed in 2")).toBeInTheDocument();
    const dialog = await hostCommandsOf("Demo extension");
    expect(step(dialog, "Update")).not.toBeNull();
  });

  it("renders independent revocation/staleness and unknown version", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/catalog")
        ? Response.json(
            catalogList({
              entries: [
                catalogEntry({
                  status: "revoked",
                  critical: { reason: "Blocked", maxVersion: "opaque" },
                }),
              ],
              revocationDataStale: true,
            }),
          )
        : undefined;
    mount();
    await screen.findByText("Version unknown");
    expect(screen.getByText("Verified")).toBeInTheDocument();
    expect(screen.getByText(/Revoked/)).toBeInTheDocument();
    expect(screen.getByText("Security advisory: Blocked")).toBeInTheDocument();
    expect(screen.getByText(/The revocation list has never been read/)).toBeInTheDocument();
  });

  it("refreshes the catalogue as the one write Browse sends", async () => {
    mount();
    await screen.findByText("Demo extension");
    fireEvent.click(screen.getByRole("button", { name: "Refresh catalogue" }));
    await waitFor(() => expect(callsTo("/refresh-catalog")).toHaveLength(1));
    expect(writes().map((c) => c.url.pathname)).toEqual(["/api/admin/extensions/refresh-catalog"]);
  });

  it("offers the pre-release switch only where a pre-release exists and saves it", async () => {
    intercept = (u) => {
      if (u.pathname.endsWith("/catalog"))
        return Response.json(
          catalogList({
            entries: [
              catalogEntry({ id: "maps", name: "Maps", prereleaseAvailable: true }),
              catalogEntry({ id: "plain", name: "Plain" }),
            ],
            total: 2,
          }),
        );
      if (u.pathname.endsWith("/prereleases")) return Response.json({ ok: true });
      return undefined;
    };
    mount();
    const switches = await screen.findAllByRole("switch", { name: "Show pre-releases" });
    expect(switches).toHaveLength(1);
    fireEvent.click(nth(switches, 0));
    await waitFor(() => expect(callsTo("/maps/prereleases", "PUT")).toHaveLength(1));
    expect(bodyOf(nth(callsTo("/maps/prereleases", "PUT"), 0))).toEqual({ show: true });
  });

  it("marks a pre-release entry and links its release notes", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/catalog")
        ? Response.json(
            catalogList({
              entries: [
                catalogEntry({
                  prerelease: true,
                  prereleaseAvailable: true,
                  showPrereleases: true,
                  changelog: "https://example.test/notes",
                }),
              ],
            }),
          )
        : undefined;
    mount();
    expect(await screen.findByText("Pre-release")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "What's new" })).toHaveAttribute(
      "href",
      "https://example.test/notes",
    );
    expect(screen.getByRole("switch", { name: "Show pre-releases" })).toBeChecked();
  });

  it("words a refused pre-release choice with the extension's name", async () => {
    intercept = (u) => {
      if (u.pathname.endsWith("/catalog"))
        return Response.json(
          catalogList({
            entries: [catalogEntry({ id: "maps", name: "Maps", prereleaseAvailable: true })],
          }),
        );
      if (u.pathname.endsWith("/prereleases"))
        return Response.json({ error: "Extension is not installed" }, { status: 404 });
      return undefined;
    };
    mount();
    fireEvent.click(await screen.findByRole("switch", { name: "Show pre-releases" }));
    await waitFor(() => expect(callsTo("/maps/prereleases", "PUT")).toHaveLength(1));
    expect(
      await screen.findByText("The pre-release choice for Maps could not be saved"),
    ).toBeInTheDocument();
  });

  it("says the pinned catalogue is shown when the latest one could not be read", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/catalog")
        ? Response.json(catalogList({ catalogSource: { mode: "latest", read: "pinned-fallback" } }))
        : undefined;
    mount();
    expect(
      await screen.findByText(
        "The latest catalogue could not be read. This is the catalogue as it was when your OpenMapX version was released.",
      ),
    ).toBeInTheDocument();
  });

  it("says when no catalogue of OpenMapX could be read and only added sources are listed", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/catalog")
        ? Response.json(catalogList({ catalogSource: { mode: "pinned", read: "unavailable" } }))
        : undefined;
    mount();
    expect(await screen.findByText(/The OpenMapX catalogue could not be read/)).toBeVisible();
  });

  it("says how old stale revocation data is and that the daily check is off", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/catalog")
        ? Response.json(
            catalogList({
              revocationDataStale: true,
              revocationCheckedAt: "2026-11-20T08:00:00.000Z",
              revocationCheckEnabled: false,
            }),
          )
        : undefined;
    mount();
    expect(await screen.findByText(/The copy read .*2026.* still applies/)).toBeVisible();
    expect(
      screen.getByText(/The daily revocation check is turned off\. Last read: .*2026/),
    ).toBeVisible();
  });

  it("saves the catalogue source through the settings and locks it when the environment sets it", async () => {
    intercept = (u, i) =>
      u.pathname.endsWith("/api/admin/settings") && i.method === "PATCH"
        ? Response.json({ ok: true, groups: [] })
        : undefined;
    const { unmount } = mount();
    fireEvent.click(screen.getByRole("tab", { name: "Sources" }));
    const select = await screen.findByRole("combobox", { name: "Catalogue" });
    expect(select).toHaveTextContent("Latest (main branch)");
    expect(
      screen.getByText(
        "With Latest, the catalogue repository's main branch decides which entries are shown as verified; with Pinned, only the entries this release recorded are.",
      ),
    ).toBeVisible();
    fireEvent.mouseDown(select);
    fireEvent.click(
      await screen.findByRole("option", { name: "Pinned (as released with this version)" }),
    );
    await waitFor(() => expect(callsTo("/api/admin/settings", "PATCH")).toHaveLength(1));
    expect(bodyOf(nth(callsTo("/api/admin/settings", "PATCH"), 0))).toEqual({
      "extensions.catalogSource": "pinned",
    });
    unmount();
    intercept = (u) =>
      u.pathname.endsWith("/catalog")
        ? Response.json(catalogList({ catalogSource: { mode: "override", read: "override" } }))
        : undefined;
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Sources" }));
    expect(await screen.findByText("Set by EXTENSION_CATALOG_URL")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Catalogue" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });
});

describe("installed extensions", () => {
  it("does not show an empty success after refetch failure of a previously empty inventory", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/installed") ? Response.json({ extensions: [] }) : undefined;
    const { qc } = mount();
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    await screen.findByText(/No extensions installed/);
    intercept = (u) =>
      u.pathname.endsWith("/installed")
        ? Response.json({ error: "Unavailable" }, { status: 500 })
        : undefined;
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["admin", "extensions", apiUrl, "installed"] });
    });
    await screen.findByText(/Showing last loaded installed extensions/);
    expect(screen.queryByText(/No extensions installed/)).toBeNull();
  });
  it("never uses another origin's cached inventory when the new origin fails", async () => {
    const { view, rerender } = mount();
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    await screen.findByRole("button", { name: "Host commands for Demo extension" });
    apiUrl = "http://second.test";
    intercept = (u) =>
      u.pathname.endsWith("/installed")
        ? Response.json({ error: "Unavailable" }, { status: 500 })
        : undefined;
    rerender(view());
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    await screen.findByText("Failed to load installed extensions.");
    expect(screen.queryByRole("button", { name: "Host commands for Demo extension" })).toBeNull();
    expect(screen.queryByText(/Showing last loaded/)).toBeNull();
  });

  it("keeps the last loaded rows and their host commands after a failed refetch", async () => {
    const refresh = deferred<Response>();
    const { qc } = mount();
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    await screen.findByText("Demo extension");
    intercept = (u) => (u.pathname.endsWith("/installed") ? refresh.promise : undefined);
    let refetch!: Promise<void>;
    act(() => {
      refetch = qc.refetchQueries({ queryKey: ["admin", "extensions", apiUrl, "installed"] });
    });
    await act(async () => {
      refresh.resolve(Response.json({ error: "Unavailable" }, { status: 500 }));
      await refetch;
    });
    await screen.findByText(/Showing last loaded installed extensions/);
    expect(screen.getByText("Update status unavailable")).toBeInTheDocument();
    const dialog = await hostCommandsOf("Demo extension");
    expect(step(dialog, "Uninstall")).not.toBeNull();
  });

  it.each(["Installed", "Sources"])("shows %s read errors before empty/success UI", async (tab) => {
    intercept = (u) =>
      u.pathname.endsWith(tab === "Installed" ? "/installed" : "/sources")
        ? Response.json({ error: "Unavailable" }, { status: 500 })
        : undefined;
    mount();
    fireEvent.click(screen.getByRole("tab", { name: tab }));
    await screen.findByText(
      tab === "Installed"
        ? "Failed to load installed extensions."
        : "Failed to load extension sources.",
    );
    expect(screen.queryByText(/No extensions installed/)).toBeNull();
  });
  it("does not label all default source content verified", async () => {
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Sources" }));
    await screen.findByText("Default catalogue");
    expect(screen.queryByText("Verified (default)")).toBeNull();
  });
  it("shows one row per state, offers no lifecycle buttons and warns while advised code runs", async () => {
    await openInstalled([
      installed({ id: "on", name: "Enabled one", hasUpdate: false }),
      installed({ id: "off", name: "Admin off", enabled: false, disabledReason: "admin" }),
      installed({
        id: "old",
        name: "Old one",
        enabled: false,
        incompatible: true,
        disabledReason: "incompatible",
        hasUpdate: true,
      }),
      installed({ id: "held", name: "Held back", incompatible: true }),
      installed({
        id: "run-adv",
        name: "Running advised",
        hasUpdate: false,
        advisoryKey: KEY,
        critical: { reason: "remote code execution", maxVersion: "2.0.0" },
      }),
      installed({
        id: "cat-run",
        name: "Catalogue running",
        hasUpdate: false,
        critical: { reason: "catalogue warning", maxVersion: "1.0.0" },
      }),
      installed({
        id: "off-adv",
        name: "Stopped advised",
        enabled: false,
        disabledReason: "admin",
        hasUpdate: false,
        advisoryKey: KEY,
        critical: { reason: "leaked tokens" },
      }),
    ]);
    await screen.findByText("Enabled one");
    for (const name of ["Update", "Enable", "Disable", "Uninstall", "Remove data"])
      expect(screen.queryByRole("button", { name })).toBeNull();
    expect(within(row("Enabled one")).getByText("Enabled")).toBeInTheDocument();
    expect(within(row("Admin off")).getByText("Disabled")).toBeInTheDocument();
    expect(
      within(row("Old one")).getByText("Disabled: not compatible with this OpenMapX version"),
    ).toBeInTheDocument();
    expect(within(row("Old one")).getByText(/Update it to a compatible version/)).toBeVisible();
    expect(within(row("Held back")).queryByText("Enabled")).toBeNull();
    expect(
      within(row("Held back")).getByText(
        "Enabled, but not loaded: not compatible with this OpenMapX version",
      ),
    ).toBeVisible();
    expect(
      within(row("Held back")).getByText(
        "Its integrations are not loaded. Its services keep running. Disable it on the host, then update or uninstall it.",
      ),
    ).toBeVisible();
    expect(
      within(row("Running advised")).getByText("Running under a security advisory"),
    ).toBeInTheDocument();
    expect(within(row("Running advised")).getByText(/remote code execution/)).toBeInTheDocument();
    expect(
      within(row("Running advised")).getByText(/Affects version 2\.0\.0 and earlier/),
    ).toBeInTheDocument();
    expect(
      within(row("Running advised")).getByText("Still running. Disable or update it on the host."),
    ).toBeInTheDocument();
    expect(
      within(row("Catalogue running")).getByText("Running under a security advisory"),
    ).toBeInTheDocument();
    expect(
      within(row("Stopped advised")).getByText("Disabled, under a security advisory"),
    ).toBeInTheDocument();
    expect(within(row("Stopped advised")).getByText("Affects every version.")).toBeInTheDocument();
    expect(
      within(row("Stopped advised")).getByText(
        "Enabling is refused while this advisory applies. Update or uninstall it on the host.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/acknowledg/i)).toBeNull();
    const running = screen.getByText(
      /^A security advisory covers Running advised, Catalogue running\./,
    );
    expect(running.textContent).toContain(
      "It does not stop code that is already running. Disable or update them on the host.",
    );
    expect(running.textContent).not.toContain("Stopped advised");
    expect(
      screen.getByText(
        "This OpenMapX version cannot run Old one, Held back. Update or uninstall them.",
      ),
    ).toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it("says when an advisory's text is unavailable", async () => {
    await openInstalled([
      installed({ id: "adv", name: "Advised", advisoryKey: KEY, critical: null }),
    ]);
    await screen.findByText("Advised");
    expect(
      within(row("Advised")).getByText(
        "A security advisory covers the installed version; its text is unavailable right now.",
      ),
    ).toBeInTheDocument();
  });

  it("opens the settings of an installed extension in its own dialog", async () => {
    await openInstalled([
      installed({ id: "maps", name: "Maps", hasSettings: true }),
      installed({ id: "plain", name: "Plain" }),
    ]);
    await screen.findByText("Maps");
    expect(within(row("Plain")).queryByRole("button", { name: /^Settings/ })).toBeNull();
    fireEvent.click(within(row("Maps")).getByRole("button", { name: "Settings of Maps" }));
    expect(await screen.findByRole("dialog", { name: "Settings dialog maps" })).toBeVisible();
    expect(settingsDialog.props.at(-1)).toMatchObject({
      extensionId: "maps",
      extensionName: "Maps",
      open: true,
    });
  });

  it("says the catalogue could not be read and still lists what is installed", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/catalog")
        ? Response.json({ error: "Unavailable" }, { status: 502 })
        : undefined;
    mount();
    expect(
      await screen.findByText(
        "The catalogue could not be read. Check this server's internet connection. Installed extensions are listed under Installed.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    expect(await screen.findByText("Demo extension")).toBeInTheDocument();
  });

  it("labels a verified entry read from the latest catalogue as verified", async () => {
    mount();
    const chip = await screen.findByText("Verified");
    fireEvent.mouseOver(chip);
    expect(
      await screen.findByRole("tooltip", { name: /A maintainer reviewed exactly this version/ }),
    ).toBeInTheDocument();
  });
});

describe("host commands of an installed extension", () => {
  it("offers update, disable and separate remove and purge commands for an enabled extension with an update", async () => {
    await openInstalled([installed({ id: "maps", name: "Maps" })]);
    const dialog = await hostCommandsOf("Maps");
    expect(within(dialog).getByText("maps")).toBeInTheDocument();
    expect(shownCommands(dialog)).toEqual([
      "openmapx ext preview <id>",
      "openmapx ext update <id> --confirmation <fingerprint>",
      "openmapx ext disable <id>",
      "openmapx ext remove <id>",
      "openmapx ext purge <id>",
    ]);
    expect(step(dialog, "Enable")).toBeNull();
    expect(
      within(dialog).getByText(
        "After removal, permanently delete the kept data. This cannot be undone.",
      ),
    ).toBeVisible();
    expect(
      within(dialog).getByText("Not deleted: backups made before now, and the audit trail."),
    ).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes()).toEqual([]);
  });

  it("offers enable for a disabled extension and no update when none is known", async () => {
    await openInstalled([
      installed({
        id: "maps",
        name: "Maps",
        enabled: false,
        disabledReason: "admin",
        hasUpdate: null,
      }),
    ]);
    const dialog = await hostCommandsOf("Maps");
    expect(step(dialog, "Update")).toBeNull();
    expect(step(dialog, "Disable")).toBeNull();
    expect(shownCommands(within(dialog).getByRole("region", { name: "Enable" }))).toEqual([
      "openmapx ext enable <id>",
    ]);
  });

  it.each([
    ["incompatible", { disabledReason: "incompatible", critical: null, advisoryKey: null }],
    ["advised from the feed", { disabledReason: "admin", critical: null, advisoryKey: KEY }],
    [
      "advised by the catalogue",
      { disabledReason: "admin", critical: { reason: "bad" }, advisoryKey: null },
    ],
  ] as const)("never offers enable for a disabled extension that is %s", async (_name, state) => {
    await openInstalled([installed({ id: "maps", name: "Maps", enabled: false, ...state })]);
    const dialog = await hostCommandsOf("Maps");
    expect(step(dialog, "Enable")).toBeNull();
    expect(shownCommands(dialog)).not.toContain("openmapx ext enable <id>");
    if (state.disabledReason === "admin")
      expect(
        within(dialog).getByText(
          "Enabling is refused while this advisory covers the installed version. Update the extension or uninstall it.",
        ),
      ).toBeVisible();
  });

  it("says that an advisory does not stop running code and offers disable and update", async () => {
    await openInstalled([
      installed({
        id: "maps",
        name: "Maps",
        advisoryKey: KEY,
        critical: { reason: "remote code execution", maxVersion: "1.5.0" },
      }),
    ]);
    const dialog = await hostCommandsOf("Maps");
    const alert = nth(within(dialog).getAllByRole("alert"), 0);
    expect(alert).toHaveTextContent("Security advisory: remote code execution");
    expect(alert).toHaveTextContent(
      "The advisory does not stop code that is already running. Disable or update the extension.",
    );
    expect(step(dialog, "Disable")).not.toBeNull();
    expect(step(dialog, "Update")).not.toBeNull();
  });

  it("does not offer keeping data while erasures are pending", async () => {
    await openInstalled([installed({ id: "maps", name: "Maps", pendingErasures: 2 })]);
    const dialog = await hostCommandsOf("Maps");
    expect(shownCommands(dialog)).not.toContain("openmapx ext remove <id>");
    expect(shownCommands(dialog)).not.toContain("openmapx ext purge <id>");
    expect(within(dialog).getByText(/2 erasure requests for this extension's data/)).toBeVisible();
  });

  it("never builds a command from a server value", async () => {
    const hostile = {
      id: "evil;rm -rf ~",
      name: "Evil $(curl x)",
      sourceUrl: "https://evil.test/extension.json",
      installedVersion: "9`id`",
      latestVersion: "10 && reboot",
    };
    intercept = (u) => {
      if (u.pathname.endsWith("/catalog"))
        return Response.json(
          catalogList({
            entries: [
              catalogEntry({ id: hostile.id, name: hostile.name, version: hostile.latestVersion }),
            ],
          }),
        );
      if (u.pathname.endsWith("/retained"))
        return Response.json({ retained: [{ extensionId: "weird id; purge --all" }] });
      return undefined;
    };
    await openInstalled([installed(hostile)]);
    const dialog = await hostCommandsOf(hostile.name);
    fireEvent.click(screen.getByText("Delete kept data on the host"));
    const values = [hostile.id, hostile.name, hostile.sourceUrl, hostile.latestVersion, "weird id"];
    const shown = [...shownCommands(dialog), ...shownCommands()];
    expect(shown.length).toBeGreaterThan(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("tab", { name: "Browse" }));
    await screen.findByText(`ID: ${hostile.id}`);
    fireEvent.click(screen.getByText("Install an extension on the host"));
    shown.push(...shownCommands());
    for (const command of shown) {
      expect(FIXED_COMMANDS).toContain(command);
      for (const value of values) expect(command).not.toContain(value);
    }
    expect(writes()).toEqual([]);
  });
});

describe("data kept from uninstalled extensions", () => {
  it("lists kept data and explains its irreversible removal on the host", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/retained")
        ? Response.json({ retained: [{ extensionId: "weather" }] })
        : undefined;
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    const section = await screen.findByRole("region", {
      name: "Data kept from uninstalled extensions",
    });
    expect(await within(section).findByText("weather")).toBeInTheDocument();
    expect(within(section).queryByRole("button")).toBeNull();
    fireEvent.click(within(section).getByText("Delete kept data on the host"));
    expect(within(section).getByText("Deleting kept data cannot be undone.")).toBeVisible();
    expect(shownCommands(section)).toEqual(["openmapx ext purge <id>"]);
    expect(writes()).toEqual([]);
  });
});

describe("catalogue sources", () => {
  it.each(["success", "error"] as const)(
    "retains source removal through Sources→Browse→Sources until %s, without blocking another URL",
    async (outcome) => {
      const pending = deferred<Response>();
      const deletes: string[] = [];
      const first = "https://custom.test/index.json",
        second = "https://other.test/index.json";
      intercept = (u, i) => {
        if (!u.pathname.endsWith("/sources")) return undefined;
        if (i.method === "DELETE") {
          const url = JSON.parse(String(i.body)).url;
          deletes.push(url);
          if (url === first)
            return deletes.filter((x) => x === first).length === 1
              ? pending.promise
              : Response.json({ error: "Duplicate reached transport" }, { status: 400 });
          return Response.json({ ok: true });
        }
        return Response.json({
          sources: [
            { url: first, label: "First catalog", isDefault: false },
            { url: second, label: "Second catalog", isDefault: false },
          ],
        });
      };
      mount();
      fireEvent.click(screen.getByRole("tab", { name: "Sources" }));
      const button = (label: string) =>
        within(screen.getByRole("row", { name: new RegExp(label) })).getByRole("button", {
          name: "Remove source",
        });
      await screen.findByText("First catalog");
      const browse = screen.getByRole("tab", { name: "Browse" });
      const confirm = async (url: string) => {
        const dialog = await screen.findByRole("dialog");
        expect(dialog).toHaveTextContent(url);
        expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
        fireEvent.click(within(dialog).getByRole("button", { name: "Remove source" }));
      };
      fireEvent.click(button("First catalog"));
      expect(deletes).toEqual([]);
      await confirm(first);
      await waitFor(() => expect(deletes).toEqual([first]));
      // Simulate a route change while the modal blocks pointer interaction.
      fireEvent.click(browse);
      fireEvent.click(screen.getByRole("tab", { name: "Sources" }));
      await screen.findByText("First catalog");
      fireEvent.click(button("First catalog"));
      await act(async () => {});
      expect(deletes).toEqual([first]);
      expect(button("First catalog")).toBeDisabled();
      expect(button("Second catalog")).not.toBeDisabled();
      fireEvent.click(button("Second catalog"));
      await confirm(second);
      await waitFor(() => expect(deletes).toEqual([first, second]));
      await screen.findByText("Source removed");
      await waitFor(() => expect(button("First catalog")).toBeDisabled());
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByText("Source removed")).toBeNull());
      await act(async () =>
        pending.resolve(
          Response.json(
            outcome === "success" ? { ok: true } : { error: "Old source removal rejected" },
            { status: outcome === "success" ? 200 : 400 },
          ),
        ),
      );
      await waitFor(() => expect(button("First catalog")).not.toBeDisabled());
      expect(screen.queryByText("Old source removal rejected")).toBeNull();
      expect(screen.queryByText("Source removed")).toBeNull();
      expect(deletes).toEqual([first, second]);
    },
  );
});

vi.mock(
  "next/navigation",
  async () => (await import("@/test/adminNavigation")).adminNavigationMock,
);
