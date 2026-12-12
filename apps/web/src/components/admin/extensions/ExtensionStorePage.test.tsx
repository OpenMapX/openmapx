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
import { catalogEntry, deferred, installed, preview } from "@/test/extensionAdmin";
import { job } from "../activity/__tests__/fixtures";
import { AdminToastProvider } from "../shared/AdminToast";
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
beforeEach(() => {
  apiUrl = "http://admin.test";
  calls = [];
  intercept = () => undefined;
  vi.stubGlobal("fetch", (raw: string, init: RequestInit) => {
    const url = new URL(raw, window.location.origin);
    calls.push({ url, init });
    const result = intercept(url, init);
    if (result) return result;
    const path = url.pathname;
    if (path.endsWith("/catalog"))
      return Response.json({
        entries: [catalogEntry()],
        total: 1,
        revocationDataStale: false,
        catalogSource: { mode: "latest", read: "latest" },
        revocationCheckedAt: null,
        revocationCheckEnabled: true,
      });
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
    if (path.endsWith("/install-preview")) return Response.json(preview());
    if (path.includes("/jobs/")) return Response.json(job());
    if (path.endsWith("/refresh-catalog")) return Response.json({ entries: 1, warnings: [] });
    return Response.json({ jobId: "job-1" }, { status: 202 });
  });
});
afterEach(() => {
  cleanup();
  for (const qc of caches.splice(0)) qc.clear();
  vi.unstubAllGlobals();
});
async function openUrl() {
  fireEvent.click(await screen.findByRole("button", { name: "Install from URL" }));
  return screen.findByLabelText("extension.json URL");
}
async function reviewUrl(value = "https://manifest.test/a.json") {
  const input = await openUrl();
  fireEvent.change(input, { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Review security" }));
}
const previewCalls = () => calls.filter((c) => c.url.pathname.endsWith("/install-preview"));
const installCalls = () => calls.filter((c) => c.url.pathname.endsWith("/install"));
const updateCalls = () => calls.filter((c) => c.url.pathname.endsWith("/update"));
/** The review dialog's title for the default preview. */
const REVIEW = "Review Demo extension v2";
/** Uninstalls through the dialog with the given data choice. */
async function uninstall(button: HTMLElement, choice: "keep" | "remove" = "keep") {
  fireEvent.click(button);
  const dialog = await screen.findByRole("dialog", { name: /^Uninstall / });
  fireEvent.click(
    within(dialog).getByRole("radio", { name: choice === "keep" ? /^Keep data/ : /^Remove data/ }),
  );
  if (choice === "remove")
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /^I understand/ }));
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: choice === "keep" ? /^Uninstall$/ : /^Uninstall and delete data$/,
    }),
  );
  // The page behind a dialog is hidden from the accessibility tree until it has closed.
  await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Uninstall / })).toBeNull());
}
const deleteCalls = () => calls.filter((c) => c.init.method === "DELETE");
/** The default preview is a community extension: its review needs the acknowledgement. */
async function acknowledge() {
  fireEvent.click(
    await screen.findByRole("checkbox", { name: /^I trust the author of this extension/ }),
  );
}
describe("actual extension forms and SDK ownership", () => {
  it("flags an installed version an advisory covers while the update stays reachable", async () => {
    const advisory = { reason: "Fixed in 2", maxVersion: "1.5.0" };
    intercept = (u) => {
      if (u.pathname.endsWith("/installed"))
        return Response.json({ extensions: [installed({ critical: advisory })] });
      if (u.pathname.endsWith("/catalog"))
        return Response.json({
          entries: [
            catalogEntry({
              installed: true,
              installedVersion: "1",
              installedCritical: advisory,
              status: "revoked",
            }),
          ],
          total: 1,
          revocationDataStale: false,
          catalogSource: { mode: "latest", read: "latest" },
          revocationCheckedAt: null,
          revocationCheckEnabled: true,
        });
      return undefined;
    };
    mount();
    const message = "The installed version is affected by a security advisory: Fixed in 2";
    expect(await screen.findByText(message)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    expect(await screen.findByText("Security advisory: Fixed in 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update" })).toBeEnabled();
  });
  it("keeps removal reachable when the update comparison is unavailable", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/installed")
        ? Response.json({ extensions: [installed({ hasUpdate: null, latestVersion: null })] })
        : undefined;
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    await screen.findByText("Update status unavailable");
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    await uninstall(screen.getByRole("button", { name: "Uninstall" }));
    await waitFor(() => expect(deleteCalls()).toHaveLength(1));
    expect(JSON.parse(String(nth(deleteCalls(), 0).init.body))).toEqual({ data: "keep" });
  });
  it.each(["displayed", "pending"])(
    "keeps stale inventory/removal and retires a %s update preview after failed refetch",
    async (state) => {
      const pending = deferred<Response>();
      const refresh = deferred<Response>();
      const { qc } = mount();
      fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
      const update = await screen.findByRole("button", { name: "Update" });
      if (state === "pending")
        intercept = (u) => (u.pathname.endsWith("/install-preview") ? pending.promise : undefined);
      fireEvent.click(update);
      await waitFor(() => expect(previewCalls()).toHaveLength(1));
      if (state === "displayed") await screen.findByText(REVIEW);
      intercept = (u) => (u.pathname.endsWith("/installed") ? refresh.promise : undefined);
      let refetch!: Promise<void>;
      act(() => {
        refetch = qc.refetchQueries({ queryKey: ["admin", "extensions", apiUrl, "installed"] });
      });
      await waitFor(() =>
        expect(calls.filter((c) => c.url.pathname.endsWith("/installed"))).toHaveLength(2),
      );
      await act(async () => {
        refresh.resolve(Response.json({ error: "Unavailable" }, { status: 500 }));
        await refetch;
      });
      await screen.findByText(/Showing last loaded installed extensions/);
      if (state === "pending") await act(async () => pending.resolve(Response.json(preview())));
      await waitFor(() => expect(screen.queryByText(REVIEW)).toBeNull());
      expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
      expect(screen.queryByText(/→ 2/)).toBeNull();
      expect(screen.getByText("Update status unavailable")).toBeInTheDocument();
      await uninstall(screen.getByRole("button", { name: "Uninstall" }));
      await waitFor(() => expect(deleteCalls()).toHaveLength(1));
      expect(calls.filter((c) => c.url.pathname.endsWith("/update"))).toHaveLength(0);
    },
  );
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
    await screen.findByRole("button", { name: "Uninstall" });
    apiUrl = "http://second.test";
    intercept = (u) =>
      u.pathname.endsWith("/installed")
        ? Response.json({ error: "Unavailable" }, { status: 500 })
        : undefined;
    rerender(view());
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    await screen.findByText("Failed to load installed extensions.");
    expect(screen.queryByRole("button", { name: "Uninstall" })).toBeNull();
    expect(screen.queryByText(/Showing last loaded/)).toBeNull();
  });
  it("renders independent revocation/staleness, unknown version and the existing critical guard", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/catalog")
        ? Response.json({
            entries: [
              catalogEntry({
                status: "revoked",
                critical: { reason: "Blocked", maxVersion: "opaque" },
              }),
            ],
            total: 1,
            revocationDataStale: true,
            catalogSource: { mode: "latest", read: "latest" },
            revocationCheckedAt: null,
            revocationCheckEnabled: true,
          })
        : undefined;
    mount();
    await screen.findByText("Version unknown");
    expect(screen.getByText("Verified")).toBeInTheDocument();
    expect(screen.getByText(/Revoked/)).toBeInTheDocument();
    expect(screen.getByText(/The revocation list has never been read/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Install" })).toBeDisabled();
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
  it("shows full ports and rating and confirms the exact preview selector/fingerprint once", async () => {
    mount();
    await reviewUrl();
    await screen.findByText("127.0.0.1:8080 → container 80/tcp");
    expect(screen.getByText(`Commit ${"a".repeat(40)}`)).toHaveStyle({ overflowWrap: "anywhere" });
    expect(screen.getByText("[::]:5353 → container 53/udp")).toBeInTheDocument();
    expect(screen.getByText("Security 4/8")).toBeInTheDocument();
    await acknowledge();
    const confirm = screen.getByRole("button", { name: "Install extension" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(installCalls()).toHaveLength(1));
    expect(JSON.parse(String(nth(installCalls(), 0).init.body))).toEqual({
      manifestUrl: "https://manifest.test/a.json",
      confirmation: "b".repeat(64),
      settings: {},
    });
    expect(nth(installCalls(), 0).url.origin).toBe(nth(previewCalls(), 0).url.origin);
  });
  it("names another provider of a capability by its installed name in the install review", async () => {
    intercept = (u) => {
      if (u.pathname.endsWith("/installed"))
        return Response.json({ extensions: [installed({ id: "oc", name: "OpenConditions" })] });
      if (u.pathname.endsWith("/install-preview"))
        return Response.json(
          preview({
            providedCapabilities: [
              {
                capability: "road-conditions-feed",
                serviceIds: ["service-demo"],
                otherProviders: [{ extensionId: "oc", serviceId: "oc-ingest" }],
              },
            ],
          }),
        );
      return undefined;
    };
    mount();
    await reviewUrl();
    expect(
      await screen.findByText(
        "Another installed extension already provides road-conditions-feed: OpenConditions. The platform reads one provider of a capability.",
      ),
    ).toBeInTheDocument();
  });
  it("installs a catalog entry with its id, fingerprint and settings, then follows the job", async () => {
    let status = "running";
    intercept = (u) => {
      if (u.pathname.endsWith("/install-preview"))
        return Response.json(
          preview({
            settings: [
              {
                key: "instanceId",
                secret: false,
                generated: false,
                required: true,
                hasValue: false,
                targets: [{ component: "service:service-demo", key: "INSTANCE_ID" }],
              },
            ],
          }),
        );
      if (u.pathname.endsWith("/install"))
        return Response.json({ jobId: "job-install" }, { status: 202 });
      if (u.pathname.includes("/jobs/"))
        return Response.json(
          job({ id: "job-install", type: "extension.install", status } as never),
        );
      return undefined;
    };
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    await acknowledge();
    const confirm = screen.getByRole("button", { name: "Install extension" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/instanceId/), {
      target: { value: "maps.example.org" },
    });
    fireEvent.click(confirm);
    await waitFor(() => expect(installCalls()).toHaveLength(1));
    expect(JSON.parse(String(nth(installCalls(), 0).init.body))).toEqual({
      id: "demo",
      confirmation: "b".repeat(64),
      settings: { instanceId: "maps.example.org" },
    });
    expect(await screen.findByText(/Installing Demo extension/)).toBeInTheDocument();
    status = "succeeded";
    expect(
      await screen.findByText("Demo extension was installed.", {}, { timeout: 3000 }),
    ).toBeInTheDocument();
  });
  it("keeps the dialog open with the outcome when the catalogue then shows the extension installed", async () => {
    let status = "running";
    intercept = (u) => {
      if (u.pathname.endsWith("/catalog"))
        return Response.json({
          entries: [
            status === "succeeded"
              ? catalogEntry({ installed: true, installedVersion: "2" })
              : catalogEntry(),
          ],
          total: 1,
          revocationDataStale: false,
          catalogSource: { mode: "latest", read: "latest" },
          revocationCheckedAt: null,
          revocationCheckEnabled: true,
        });
      if (u.pathname.endsWith("/install"))
        return Response.json({ jobId: "job-install" }, { status: 202 });
      if (u.pathname.includes("/jobs/"))
        return Response.json(
          job({ id: "job-install", type: "extension.install", status } as never),
        );
      return undefined;
    };
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    await acknowledge();
    fireEvent.click(screen.getByRole("button", { name: "Install extension" }));
    expect(await screen.findByText(/Installing Demo extension/)).toBeInTheDocument();
    status = "succeeded";
    // The settled job refreshes the catalogue, whose entry now reads installed.
    await waitFor(
      () =>
        expect(calls.filter((c) => c.url.pathname.endsWith("/catalog")).length).toBeGreaterThan(1),
      { timeout: 3000 },
    );
    expect(
      await screen.findByText("Demo extension was installed.", {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Installed", hidden: true })).toBeInTheDocument(),
    );
    // Longer than the dialog's closing transition.
    await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
    expect(screen.getByText("Demo extension was installed.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText(REVIEW)).toBeNull());
  });
  it("keeps the dialog open with the outcome when the installed list then shows the new version", async () => {
    let status = "running";
    intercept = (u) => {
      if (u.pathname.endsWith("/installed"))
        return Response.json({
          extensions: [
            status === "succeeded"
              ? installed({ installedVersion: "2", hasUpdate: false, latestVersion: "2" })
              : installed(),
          ],
        });
      if (u.pathname.endsWith("/update"))
        return Response.json({ jobId: "job-update" }, { status: 202 });
      if (u.pathname.includes("/jobs/"))
        return Response.json(job({ id: "job-update", type: "extension.install", status } as never));
      return undefined;
    };
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    fireEvent.click(await screen.findByRole("button", { name: "Update" }));
    await acknowledge();
    fireEvent.click(screen.getByRole("button", { name: "Update extension" }));
    expect(await screen.findByText(/Updating Demo extension/)).toBeInTheDocument();
    status = "succeeded";
    await waitFor(
      () => expect(screen.queryByRole("button", { name: "Update", hidden: true })).toBeNull(),
      { timeout: 3000 },
    );
    // Longer than the dialog's closing transition.
    await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
    expect(screen.getByText("Demo extension was updated.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText(REVIEW)).toBeNull());
  });
  it("explains a failed install job in the dialog", async () => {
    intercept = (u) => {
      if (u.pathname.endsWith("/install"))
        return Response.json({ jobId: "job-install" }, { status: 202 });
      if (u.pathname.includes("/jobs/"))
        return Response.json(
          job({
            id: "job-install",
            type: "extension.install",
            status: "failed",
            error:
              'Install failed at step "pull": Failed to pull community service image service-demo',
            result: {
              failedStep: "pull",
              rollback: {
                outcome: "incomplete",
                leftBehind: ["service repository https://example.test/demo"],
              },
              configuration: null,
            },
            finishedAt: "2026-10-21T10:05:00.000Z",
          } as never),
        );
      return undefined;
    };
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    await acknowledge();
    fireEvent.click(screen.getByRole("button", { name: "Install extension" }));
    expect(await screen.findByText("The install failed")).toBeInTheDocument();
    expect(screen.getByText("It stopped while pulling the images.")).toBeInTheDocument();
    expect(screen.getByText(/Failed to pull community service image/)).toBeInTheDocument();
    expect(screen.getByText("service repository https://example.test/demo")).toBeInTheDocument();
  });
  it("puts a setting the install refuses on its field and lets the review be confirmed again", async () => {
    intercept = (u) => {
      if (u.pathname.endsWith("/install-preview"))
        return Response.json(
          preview({
            settings: [
              {
                key: "instanceId",
                secret: false,
                generated: false,
                required: false,
                hasValue: false,
                targets: [{ component: "service:service-demo", key: "INSTANCE_ID" }],
              },
            ],
          }),
        );
      if (u.pathname.endsWith("/install"))
        return Response.json(
          { error: 'Setting "instanceId" may hold at most 8192 characters' },
          { status: 400 },
        );
      return undefined;
    };
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    await acknowledge();
    fireEvent.change(screen.getByLabelText(/instanceId/), { target: { value: "x".repeat(9000) } });
    fireEvent.click(screen.getByRole("button", { name: "Install extension" }));
    expect(await screen.findByText("may hold at most 8192 characters")).toHaveAttribute(
      "role",
      "alert",
    );
    expect(screen.getByLabelText(/instanceId/)).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Install extension" })).toBeEnabled();
    // Correcting the field drops the refusal of the old value.
    fireEvent.change(screen.getByLabelText(/instanceId/), {
      target: { value: "maps.example.org" },
    });
    expect(screen.queryByText("may hold at most 8192 characters")).toBeNull();
    expect(screen.getByLabelText(/instanceId/)).toHaveAttribute("aria-invalid", "false");
  });
  it("says why the platform refused a preview, in the reader's words with the platform's reason", async () => {
    const reason =
      'Extension id "catalog" is reserved: /api/admin/extensions/catalog is a fixed path of the admin API';
    intercept = (u) =>
      u.pathname.endsWith("/install-preview")
        ? Response.json({ code: "EXTENSION_ID_RESERVED", error: reason }, { status: 400 })
        : undefined;
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("This extension cannot be installed here")).toBeInTheDocument();
    expect(
      within(dialog).getByText("OpenMapX reserves this extension's id, so it cannot be installed."),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(reason)).toBeInTheDocument();
    expect(screen.queryByText("Extension preview failed")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
  it("lists each problem of a rejected repository", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/install-preview")
        ? Response.json(
            {
              code: "EXTENSION_REPOSITORY_REJECTED",
              error:
                "Service repository https://git.test/demo was rejected: service.json: requests host path /var/run/docker.sock; service.json: more than 8 schemas",
            },
            { status: 400 },
          )
        : undefined;
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(
        "A service repository of this extension breaks the rules for community services.",
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText("service.json: requests host path /var/run/docker.sock"),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("service.json: more than 8 schemas")).toBeInTheDocument();
  });
  it.each(["install", "update"] as const)(
    "words an active-job refusal on %s using its code",
    async (action) => {
      intercept = (u) =>
        u.pathname.endsWith(`/${action}`)
          ? Response.json({ code: "EXTENSION_JOB_ACTIVE", error: "server text" }, { status: 409 })
          : undefined;
      mount();
      if (action === "update") fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
      fireEvent.click(
        await screen.findByRole("button", { name: action === "install" ? "Install" : "Update" }),
      );
      await acknowledge();
      fireEvent.click(
        screen.getByRole("button", {
          name: action === "install" ? "Install extension" : "Update extension",
        }),
      );
      expect(
        await screen.findByText(/Another change to this extension is queued or running/),
      ).toBeInTheDocument();
    },
  );
  it.each(["preview", "install", "update"] as const)(
    "words an unverified revocation refusal during %s review",
    async (stage) => {
      intercept = (u) =>
        u.pathname.endsWith(stage === "preview" ? "/install-preview" : `/${stage}`)
          ? Response.json(
              { code: "EXTENSION_REVOCATION_UNVERIFIED", error: "The feed cannot be read" },
              { status: 400 },
            )
          : undefined;
      mount();
      if (stage === "update") fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
      fireEvent.click(
        await screen.findByRole("button", { name: stage === "update" ? "Update" : "Install" }),
      );
      if (stage !== "preview") {
        await acknowledge();
        fireEvent.click(
          screen.getByRole("button", {
            name: stage === "update" ? "Update extension" : "Install extension",
          }),
        );
      }
      const dialog = await screen.findByRole("dialog");
      expect(
        await within(dialog).findByText(/Whether this extension was revoked cannot be checked/),
      ).toBeInTheDocument();
      expect(within(dialog).getByText("The feed cannot be read")).toBeInTheDocument();
    },
  );
  it("words a stale confirmation for the dialog, not for the command line", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/install")
        ? Response.json(
            {
              code: "EXTENSION_REVIEW_STALE",
              error: "This extension needs a fresh review and explicit confirmation",
            },
            { status: 400 },
          )
        : undefined;
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    await acknowledge();
    fireEvent.click(screen.getByRole("button", { name: "Install extension" }));
    expect(
      await screen.findByText(
        "This review is out of date. Close it and review the extension again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/explicit confirmation/)).toBeNull();
  });
  it("puts a value its target field refuses on that field", async () => {
    intercept = (u) => {
      if (u.pathname.endsWith("/install-preview"))
        return Response.json(
          preview({
            settings: [
              {
                key: "logLevel",
                secret: false,
                generated: false,
                required: false,
                hasValue: false,
                targets: [{ component: "service:service-demo", key: "LOG_LEVEL" }],
              },
            ],
          }),
        );
      if (u.pathname.endsWith("/install"))
        return Response.json(
          {
            code: "INVALID_EXTENSION_SETTING",
            error:
              'Setting "logLevel": service "service-demo" refuses it: "LOG_LEVEL" must be one of: info, debug',
          },
          { status: 400 },
        );
      return undefined;
    };
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    await acknowledge();
    fireEvent.change(screen.getByLabelText(/logLevel/), { target: { value: "trace" } });
    fireEvent.click(screen.getByRole("button", { name: "Install extension" }));
    expect(
      await screen.findByText(
        'service "service-demo" refuses it: "LOG_LEVEL" must be one of: info, debug',
      ),
    ).toHaveAttribute("role", "alert");
    expect(screen.getByLabelText(/logLevel/)).toHaveAttribute("aria-invalid", "true");
    expect(
      screen.getByText("A setting was refused. The marked field says why."),
    ).toBeInTheDocument();
  });
  it("follows a job pending recovery as that, not as running", async () => {
    intercept = (u) => {
      if (u.pathname.endsWith("/install"))
        return Response.json({ jobId: "job-install" }, { status: 202 });
      if (u.pathname.includes("/jobs/"))
        return Response.json(
          job({
            id: "job-install",
            type: "extension.install",
            status: "running",
            result: {
              failedStep: "health.wait",
              rollback: {
                outcome: "incomplete",
                leftBehind: ["database role demo_writer"],
                nextAttemptAt: "2026-12-01T10:02:00.000Z",
              },
              configuration: null,
              observation: {
                state: "unknown",
                reason: "recovery_required",
                nextCheckAt: "2026-12-01T10:01:00.000Z",
              },
            },
          } as never),
        );
      return undefined;
    };
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    await acknowledge();
    fireEvent.click(screen.getByRole("button", { name: "Install extension" }));
    expect(await screen.findByText("The change failed and is not undone yet")).toBeInTheDocument();
    expect(screen.queryByText(/You can close this dialog/)).toBeNull();
    expect(screen.getByText("database role demo_writer")).toBeInTheDocument();
    expect(screen.getByText(/It is tried again on its own at/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry recovery" })).toBeInTheDocument();
  });
  it("never calls a rollback undone that did not finish, even when it names nothing left", async () => {
    intercept = (u) => {
      if (u.pathname.endsWith("/install"))
        return Response.json({ jobId: "job-install" }, { status: 202 });
      if (u.pathname.includes("/jobs/"))
        return Response.json(
          job({
            id: "job-install",
            type: "extension.install",
            status: "failed",
            error: 'Install failed at step "pull": Failed to pull community service image',
            result: {
              failedStep: "pull",
              rollback: { outcome: "incomplete", leftBehind: [] },
              configuration: null,
            },
            finishedAt: "2026-10-21T10:05:00.000Z",
          } as never),
        );
      return undefined;
    };
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    await acknowledge();
    fireEvent.click(screen.getByRole("button", { name: "Install extension" }));
    expect(await screen.findByText("The install failed")).toBeInTheDocument();
    expect(screen.queryByText("Everything it had changed was undone.")).toBeNull();
    expect(screen.getByText(/what remains is not known/)).toBeInTheDocument();
  });
  it.each(["input-aba", "close-reopen", "tab", "origin-aba"])(
    "retires a delayed preview across %s",
    async (change) => {
      const pending = deferred<Response>();
      intercept = (u) => (u.pathname.endsWith("/install-preview") ? pending.promise : undefined);
      const { view, rerender } = mount();
      if (change === "tab") fireEvent.click(await screen.findByRole("button", { name: "Install" }));
      else await reviewUrl();
      await waitFor(() => expect(previewCalls()).toHaveLength(1));
      if (change === "input-aba") {
        fireEvent.change(screen.getByLabelText("extension.json URL"), {
          target: { value: "https://manifest.test/b.json" },
        });
        fireEvent.change(screen.getByLabelText("extension.json URL"), {
          target: { value: "https://manifest.test/a.json" },
        });
      }
      if (change === "close-reopen") {
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        await openUrl();
      }
      if (change === "tab") {
        fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
        fireEvent.click(screen.getByRole("tab", { name: "Browse" }));
      }
      if (change === "origin-aba") {
        apiUrl = "http://second.test";
        rerender(view());
        apiUrl = "http://admin.test";
        rerender(view());
      }
      await act(async () => pending.resolve(Response.json(preview())));
      expect(screen.queryByText(REVIEW)).toBeNull();
      expect(installCalls()).toHaveLength(0);
    },
  );
  it("retires an already displayed confirmation on origin replacement and return", async () => {
    const { view, rerender } = mount();
    await reviewUrl();
    await screen.findByText(REVIEW);
    apiUrl = "http://second.test";
    rerender(view());
    apiUrl = "http://admin.test";
    rerender(view());
    expect(screen.queryByText(REVIEW)).toBeNull();
  });
  it.each(["success", "error"])(
    "suppresses late source %s effects after input ABA but retains old-origin cache effects",
    async (outcome) => {
      const pending = deferred<Response>();
      intercept = (u, i) =>
        u.pathname.endsWith("/sources") && i.method === "POST" ? pending.promise : undefined;
      const { qc } = mount();
      fireEvent.click(screen.getByRole("tab", { name: "Sources" }));
      fireEvent.click(await screen.findByRole("button", { name: "Add source" }));
      const label = screen.getByLabelText("Label");
      const url = screen.getByLabelText("Catalogue URL (HTTPS)");
      fireEvent.change(label, { target: { value: "A" } });
      fireEvent.change(url, { target: { value: "https://new.test/index.json" } });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      await waitFor(() => expect(calls.some((c) => c.init.method === "POST")).toBe(true));
      fireEvent.change(label, { target: { value: "B" } });
      fireEvent.change(label, { target: { value: "A" } });
      const installedKey = ["admin", "extensions", apiUrl, "installed"];
      qc.setQueryData(installedKey, { extensions: [] });
      await act(async () =>
        pending.resolve(
          Response.json(outcome === "success" ? { ok: true } : { error: "Rejected old source" }, {
            status: outcome === "success" ? 200 : 400,
          }),
        ),
      );
      await waitFor(() =>
        expect(
          screen.queryByText(outcome === "success" ? "Source added" : "Rejected old source"),
        ).toBeNull(),
      );
      expect(screen.getByLabelText("Label")).toHaveValue("A");
      if (outcome === "success")
        await waitFor(() => expect(qc.getQueryState(installedKey)?.isInvalidated).toBe(true));
    },
  );
  it("uses explicit update wording and a server port mismatch never retries or approves a new preview", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/update")
        ? Response.json({ error: "Host port confirmation does not match" }, { status: 400 })
        : undefined;
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    fireEvent.click(await screen.findByRole("button", { name: "Update" }));
    await screen.findByText(REVIEW);
    await acknowledge();
    fireEvent.click(screen.getByRole("button", { name: "Update extension" }));
    await screen.findByText("Host port confirmation does not match");
    expect(updateCalls()).toHaveLength(1);
    expect(previewCalls()).toHaveLength(1);
  });
  it("sends an update's fingerprint, settings and the backup choice", async () => {
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    fireEvent.click(await screen.findByRole("button", { name: "Update" }));
    await acknowledge();
    expect(
      screen.getByRole("checkbox", {
        name: "Take a full backup first (the database and every volume marked for backup)",
      }),
    ).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Update extension" }));
    await waitFor(() => expect(updateCalls()).toHaveLength(1));
    expect(nth(updateCalls(), 0).url.pathname).toBe("/api/admin/extensions/demo/update");
    expect(JSON.parse(String(nth(updateCalls(), 0).init.body))).toEqual({
      confirmation: "b".repeat(64),
      settings: {},
      backup: true,
    });
  });
  it("retires a displayed preview when its catalog snapshot changes", async () => {
    const { qc } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    await screen.findByText(REVIEW);
    act(() =>
      qc.setQueryData(["admin", "extensions", apiUrl, "catalog", { q: "", trust: "", type: "" }], {
        entries: [catalogEntry({ critical: { reason: "New advisory" }, status: "revoked" })],
        total: 1,
        revocationDataStale: false,
        catalogSource: { mode: "latest", read: "latest" },
        revocationCheckedAt: null,
        revocationCheckEnabled: true,
      }),
    );
    await waitFor(() => expect(screen.queryByText(REVIEW)).toBeNull());
    expect(installCalls()).toHaveLength(0);
  });
  it.each(["success", "error"])(
    "keeps the newest input session's preview when an older preview %s arrives later",
    async (outcome) => {
      const old = deferred<Response>();
      const fresh = deferred<Response>();
      let count = 0;
      intercept = (u) =>
        u.pathname.endsWith("/install-preview")
          ? ++count === 1
            ? old.promise
            : fresh.promise
          : undefined;
      mount();
      await reviewUrl();
      await waitFor(() => expect(previewCalls()).toHaveLength(1));
      fireEvent.change(screen.getByLabelText("extension.json URL"), {
        target: { value: "https://manifest.test/new.json" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Review security" }));
      await waitFor(() => expect(previewCalls()).toHaveLength(2));
      await act(async () =>
        fresh.resolve(
          Response.json(
            preview({
              extension: { id: "new", name: "Fresh extension", version: "3" },
              confirmation: "c".repeat(64),
            }),
          ),
        ),
      );
      await screen.findByText("Review Fresh extension v3");
      await act(async () =>
        old.resolve(
          Response.json(outcome === "success" ? preview() : { error: "Old preview rejected" }, {
            status: outcome === "success" ? 200 : 400,
          }),
        ),
      );
      expect(screen.getByText("Review Fresh extension v3")).toBeInTheDocument();
      expect(screen.queryByText("Old preview rejected")).toBeNull();
      await acknowledge();
      fireEvent.click(screen.getByRole("button", { name: "Install extension" }));
      await waitFor(() => expect(installCalls()).toHaveLength(1));
      expect(JSON.parse(String(nth(installCalls(), 0).init.body))).toEqual({
        manifestUrl: "https://manifest.test/new.json",
        confirmation: "c".repeat(64),
        settings: {},
      });
    },
  );
  it.each(["success", "error"])(
    "suppresses a disposed page's late install %s toast while accepted work stays observed",
    async (outcome) => {
      const pending = deferred<Response>();
      intercept = (u) => (u.pathname.endsWith("/install") ? pending.promise : undefined);
      const { view, rerender } = mount();
      await reviewUrl();
      await acknowledge();
      fireEvent.click(await screen.findByRole("button", { name: "Install extension" }));
      await waitFor(() => expect(installCalls()).toHaveLength(1));
      rerender(view(false));
      rerender(view());
      await screen.findByRole("button", { name: "Install from URL" });
      await act(async () =>
        pending.resolve(
          Response.json(
            outcome === "success" ? { jobId: "job-1" } : { error: "Old install rejected" },
            { status: outcome === "success" ? 202 : 400 },
          ),
        ),
      );
      expect(screen.queryByText(/Install queued|Old install rejected/)).toBeNull();
      if (outcome === "success")
        await waitFor(() =>
          expect(calls.some((c) => c.url.pathname.includes("/jobs/job-1"))).toBe(true),
        );
    },
  );
  it("rejects a response for a different selected row", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/install-preview")
        ? Response.json(
            preview({ extension: { id: "other", name: "Other extension", version: "2" } }),
          )
        : undefined;
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    await screen.findByText("Extension preview failed");
    expect(screen.queryByText(REVIEW)).toBeNull();
    expect(installCalls()).toHaveLength(0);
  });
});

describe("destructive target exclusion survives tab disposal", () => {
  it.each(["success", "error"] as const)(
    "retains an uninstall guard through Installed→Browse→Installed until %s, without blocking another ID",
    async (outcome) => {
      const pending = deferred<Response>();
      const deletes: string[] = [];
      intercept = (u, i) => {
        if (u.pathname.endsWith("/installed"))
          return Response.json({
            extensions: [installed(), installed({ id: "other", name: "Other extension" })],
          });
        if (i.method === "DELETE") {
          const id = decodeURIComponent(u.pathname.split("/").at(-1) ?? "");
          deletes.push(id);
          if (id === "demo")
            return deletes.filter((x) => x === "demo").length === 1
              ? pending.promise
              : Response.json({ error: "Duplicate reached transport" }, { status: 400 });
          return Response.json({ jobId: "other-job" }, { status: 202 });
        }
        if (u.pathname.includes("/jobs/"))
          return Response.json(job({ id: u.pathname.split("/").at(-1) }));
        return undefined;
      };
      mount();
      fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
      const button = (name: string) =>
        within(screen.getByRole("row", { name: new RegExp(name) })).getByRole("button", {
          name: "Uninstall",
        });
      await screen.findByText("Demo extension");
      await uninstall(button("Demo extension"));
      await waitFor(() => expect(deletes).toEqual(["demo"]));
      expect(button("Demo extension")).toBeDisabled();
      fireEvent.click(screen.getByRole("tab", { name: "Browse" }));
      fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
      await screen.findByText("Demo extension");
      fireEvent.click(button("Demo extension"));
      await act(async () => {});
      expect(screen.queryByRole("dialog", { name: /^Uninstall / })).toBeNull();
      expect(deletes).toEqual(["demo"]);
      expect(button("Demo extension")).toBeDisabled();
      expect(button("Other extension")).not.toBeDisabled();
      await uninstall(button("Other extension"));
      await waitFor(() => expect(deletes).toEqual(["demo", "other"]));
      await screen.findByText("Removal queued for Other extension. Check Activity for completion.");
      expect(button("Demo extension")).toBeDisabled();
      await act(async () =>
        pending.resolve(
          Response.json(
            outcome === "success" ? { jobId: "original-job" } : { error: "Old uninstall rejected" },
            { status: outcome === "success" ? 202 : 400 },
          ),
        ),
      );
      await waitFor(() => expect(button("Demo extension")).not.toBeDisabled());
      expect(screen.queryByText("Old uninstall rejected")).toBeNull();
      expect(
        screen.queryByText("Removal queued for Demo extension. Check Activity for completion."),
      ).toBeNull();
      expect(deletes).toEqual(["demo", "other"]);
      if (outcome === "success")
        await waitFor(() =>
          expect(calls.some((c) => c.url.pathname.endsWith("/jobs/original-job"))).toBe(true),
        );
    },
  );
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
      fireEvent.click(button("First catalog"));
      await waitFor(() => expect(deletes).toEqual([first]));
      fireEvent.click(screen.getByRole("tab", { name: "Browse" }));
      fireEvent.click(screen.getByRole("tab", { name: "Sources" }));
      await screen.findByText("First catalog");
      fireEvent.click(button("First catalog"));
      await act(async () => {});
      expect(deletes).toEqual([first]);
      expect(button("First catalog")).toBeDisabled();
      expect(button("Second catalog")).not.toBeDisabled();
      fireEvent.click(button("Second catalog"));
      await waitFor(() => expect(deletes).toEqual([first, second]));
      await screen.findByText("Source removed");
      expect(button("First catalog")).toBeDisabled();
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
const KEY = "a".repeat(64);
const ADVISED = installed({
  id: "maps",
  name: "Maps",
  enabled: false,
  disabledReason: "advisory",
  advisoryKey: KEY,
  critical: { reason: "credential theft", maxVersion: "1.2.0" },
  hasUpdate: false,
});
const callsTo = (suffix: string, method = "POST") =>
  calls.filter((c) => c.url.pathname.endsWith(suffix) && c.init.method === method);
const bodyOf = (call: { init: RequestInit }) => JSON.parse(String(call.init.body));
const row = (name: string) => screen.getByRole("row", { name: new RegExp(name) });
async function rowButton(rowName: string, name: string) {
  const found = await screen.findByRole("row", { name: new RegExp(rowName) });
  return within(found).findByRole("button", { name });
}
async function openInstalled(extensions: unknown[]) {
  const previous = intercept;
  intercept = (u, i) =>
    u.pathname.endsWith("/installed") ? Response.json({ extensions }) : previous(u, i);
  mount();
  fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
}

describe("extension state, data choices and notices", () => {
  beforeEach(() => {
    settingsDialog.props = [];
  });

  it("shows one row per state and keeps Update available for a disabled row", async () => {
    await openInstalled([
      installed({ id: "on", name: "Enabled one", hasUpdate: false }),
      installed({ id: "off", name: "Admin off", enabled: false, disabledReason: "admin" }),
      { ...ADVISED, id: "adv", name: "Advised one" },
      installed({
        id: "old",
        name: "Old one",
        enabled: false,
        disabledReason: "incompatible",
        hasUpdate: true,
      }),
      installed({
        id: "ack",
        name: "Acknowledged one",
        hasUpdate: false,
        advisoryKey: KEY,
        advisoryAcknowledged: true,
        critical: { reason: "weak crypto" },
      }),
      installed({
        id: "run-adv",
        name: "Running advised",
        enabled: true,
        hasUpdate: false,
        advisoryKey: KEY,
        advisoryAcknowledged: false,
        critical: { reason: "remote code execution", maxVersion: "2.0.0" },
      }),
      installed({
        id: "manual-adv",
        name: "Manual advised",
        enabled: false,
        disabledReason: "advisory",
        hasUpdate: false,
        advisoryKey: KEY,
        advisoryAcknowledged: true,
        critical: { reason: "leaked tokens", maxVersion: "1.5.0" },
      }),
      installed({
        id: "cat-run",
        name: "Catalogue running",
        enabled: true,
        hasUpdate: false,
        advisoryKey: null,
        advisoryAcknowledged: false,
        critical: { reason: "catalogue warning", maxVersion: "1.0.0" },
      }),
      installed({
        id: "cat-off",
        name: "Catalogue disabled",
        enabled: false,
        disabledReason: "admin",
        hasUpdate: false,
        advisoryKey: null,
        advisoryAcknowledged: false,
        critical: { reason: "catalogue block" },
      }),
      installed({
        id: "incompat-adv",
        name: "Incompatible advised",
        enabled: false,
        disabledReason: "incompatible",
        hasUpdate: true,
        advisoryKey: KEY,
        advisoryAcknowledged: false,
        critical: { reason: "unsafe parser", maxVersion: "1.2.0" },
      }),
    ]);
    await screen.findByText("Enabled one");
    expect(within(row("Enabled one")).getByText("Enabled")).toBeInTheDocument();
    expect(within(row("Enabled one")).getByRole("button", { name: "Disable" })).toBeEnabled();
    expect(within(row("Admin off")).getByText("Disabled")).toBeInTheDocument();
    expect(within(row("Admin off")).getByRole("button", { name: "Enable" })).toBeEnabled();
    expect(within(row("Admin off")).getByRole("button", { name: "Update" })).toBeEnabled();
    expect(
      within(row("Advised one")).getByText("Disabled by a security advisory"),
    ).toBeInTheDocument();
    expect(within(row("Advised one")).getByText(/credential theft/)).toBeInTheDocument();
    expect(within(row("Advised one")).getByText(/Not acknowledged\./)).toBeInTheDocument();
    expect(within(row("Advised one")).getByRole("button", { name: "Enable" })).toBeEnabled();
    expect(
      within(row("Old one")).getByText("Disabled: not compatible with this OpenMapX version"),
    ).toBeInTheDocument();
    expect(within(row("Old one")).getByText(/Update it to a compatible version/)).toBeVisible();
    expect(within(row("Old one")).queryByRole("button", { name: "Enable" })).toBeNull();
    expect(within(row("Old one")).getByRole("button", { name: "Update" })).toBeEnabled();
    expect(within(row("Old one")).getByRole("button", { name: "Uninstall" })).toBeEnabled();
    expect(
      within(row("Acknowledged one")).getByText("Enabled despite a security advisory"),
    ).toBeInTheDocument();
    expect(within(row("Acknowledged one")).getByText(/weak crypto/)).toBeInTheDocument();
    expect(
      within(row("Acknowledged one")).getByText(
        "An administrator read this advisory and enabled it again.",
      ),
    ).toBeInTheDocument();
    expect(
      within(row("Running advised")).getByText("Enabled, under a security advisory"),
    ).toBeInTheDocument();
    expect(within(row("Running advised")).getByText(/remote code execution/)).toBeInTheDocument();
    expect(
      within(row("Running advised")).getByText(/Affects version 2\.0\.0 and earlier/),
    ).toBeInTheDocument();
    expect(
      within(row("Running advised")).getByText(/Disable, update or uninstall it\./),
    ).toBeInTheDocument();
    expect(within(row("Running advised")).getByRole("button", { name: "Disable" })).toBeEnabled();
    expect(within(row("Manual advised")).getByText("Disabled")).toBeInTheDocument();
    expect(within(row("Manual advised")).queryByText("Disabled by a security advisory")).toBeNull();
    expect(within(row("Manual advised")).getByText(/leaked tokens/)).toBeInTheDocument();
    expect(
      within(row("Manual advised")).getByText(/Affects version 1\.5\.0 and earlier/),
    ).toBeInTheDocument();
    expect(
      within(row("Manual advised")).getByText(
        /Disabled by an administrator\. This advisory was acknowledged earlier/,
      ),
    ).toBeInTheDocument();
    expect(within(row("Manual advised")).getByRole("button", { name: "Enable" })).toBeEnabled();
    expect(
      within(row("Catalogue running")).getByText("Enabled, under a security advisory"),
    ).toBeInTheDocument();
    expect(within(row("Catalogue running")).getByText(/catalogue warning/)).toBeInTheDocument();
    expect(
      within(row("Catalogue running")).getByText(/Affects version 1\.0\.0 and earlier/),
    ).toBeInTheDocument();
    expect(
      within(row("Catalogue running")).getByText(
        "This advisory covers the installed version. Disable, update or uninstall it.",
      ),
    ).toBeInTheDocument();
    expect(within(row("Catalogue running")).queryByText(/Not acknowledged/)).toBeNull();
    expect(within(row("Catalogue disabled")).getByText("Disabled")).toBeInTheDocument();
    expect(
      within(row("Catalogue disabled")).queryByText("Disabled by a security advisory"),
    ).toBeNull();
    expect(within(row("Catalogue disabled")).getByText(/catalogue block/)).toBeInTheDocument();
    expect(
      within(row("Catalogue disabled")).getByText("Affects every version."),
    ).toBeInTheDocument();
    expect(
      within(row("Catalogue disabled")).getByText(
        "Enable asks you to confirm before it turns the extension on.",
      ),
    ).toBeInTheDocument();
    expect(
      within(row("Catalogue disabled")).queryByText(/Not acknowledged|acknowledge/),
    ).toBeNull();
    expect(within(row("Catalogue disabled")).getByRole("button", { name: "Enable" })).toBeEnabled();
    expect(
      within(row("Incompatible advised")).getByText(
        "Disabled: not compatible with this OpenMapX version",
      ),
    ).toBeInTheDocument();
    expect(within(row("Incompatible advised")).getByText(/unsafe parser/)).toBeInTheDocument();
    expect(
      within(row("Incompatible advised")).getByText(/Affects version 1\.2\.0 and earlier/),
    ).toBeInTheDocument();
    expect(
      within(row("Incompatible advised")).getByText(/Update it to a compatible version/),
    ).toBeInTheDocument();
    expect(
      within(row("Incompatible advised")).queryByText(
        /Not acknowledged|Choose Enable|Disabled by an administrator/,
      ),
    ).toBeNull();
    expect(
      within(row("Incompatible advised")).queryByRole("button", { name: "Enable" }),
    ).toBeNull();
    expect(
      screen.getByText(/This OpenMapX version cannot run Old one, Incompatible advised/),
    ).toBeInTheDocument();
    const disabledAlert = screen.getByText(/A security advisory covers Advised one\./);
    expect(disabledAlert).toBeInTheDocument();
    expect(disabledAlert.textContent).not.toContain("Manual advised");
    expect(disabledAlert.textContent).not.toContain("Incompatible advised");
    const runningAlert = screen.getByText(
      /A security advisory covers Running advised, and it is still running without an administrator's acknowledgement\./,
    );
    expect(runningAlert).toBeInTheDocument();
    expect(runningAlert.textContent).not.toContain("Catalogue running");
    expect(
      screen.getByText(
        "A security advisory covers Catalogue running, and it is still running. Disable, update or uninstall it.",
      ),
    ).toBeInTheDocument();
  });

  it("does not suggest Enable when an enabled acknowledged extension has no advisory text", async () => {
    await openInstalled([
      installed({
        id: "ack",
        name: "Acknowledged one",
        enabled: true,
        advisoryKey: KEY,
        advisoryAcknowledged: true,
        critical: null,
      }),
    ]);
    await screen.findByText("Acknowledged one");
    expect(
      within(row("Acknowledged one")).getByText(
        "A security advisory covers the installed version; its text is unavailable right now.",
      ),
    ).toBeInTheDocument();
    expect(within(row("Acknowledged one")).queryByText(/Choose Enable/)).toBeNull();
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

  it("asks again after closing the same advisory", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/maps/enable")
        ? Response.json(
            {
              code: "EXTENSION_ADVISORY_UNACKNOWLEDGED",
              error: "Extension is under a security advisory",
              advisory: { key: KEY, reason: "credential theft", maxVersion: "1.2.0" },
            },
            { status: 409 },
          )
        : undefined;
    await openInstalled([ADVISED]);
    fireEvent.click(await rowButton("Maps", "Enable"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(within(dialog).getByRole("checkbox", { hidden: true })).toBeChecked();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(await rowButton("Maps", "Enable"));
    expect(within(await screen.findByRole("dialog")).getByRole("checkbox")).not.toBeChecked();
  });

  it("asks for the acknowledgement when enabling under an advisory", async () => {
    let enables = 0;
    intercept = (u) => {
      if (!u.pathname.endsWith("/maps/enable")) return undefined;
      enables++;
      return enables === 1
        ? Response.json(
            {
              code: "EXTENSION_ADVISORY_UNACKNOWLEDGED",
              error: "Extension is under a security advisory",
              advisory: { key: KEY, reason: "credential theft", maxVersion: "1.2.0" },
            },
            { status: 409 },
          )
        : Response.json({ jobId: "job-enable" }, { status: 202 });
    };
    await openInstalled([ADVISED]);
    fireEvent.click(await rowButton("Maps", "Enable"));
    const dialog = await screen.findByRole("dialog", {
      name: "Enable Maps despite a security advisory?",
    });
    expect(within(dialog).getByText(/credential theft/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Affects version 1\.2\.0 and earlier/)).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Enable anyway" });
    expect(confirm).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /I have read this advisory/ }));
    fireEvent.click(confirm);
    await waitFor(() => expect(callsTo("/maps/enable")).toHaveLength(2));
    expect(
      calls
        .filter((c) => c.url.pathname.endsWith("/maps/enable"))
        .map((c) => (c.init.body ? bodyOf(c) : null)),
    ).toEqual([null, { acknowledgeAdvisory: KEY }]);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /despite a security advisory/ })).toBeNull(),
    );
  });

  it("asks for confirmation naming the advisory when re-enabling an extension whose advisory was acknowledged earlier", async () => {
    intercept = (u) => {
      if (u.pathname.endsWith("/maps/enable"))
        return Response.json({ jobId: "job-reenable" }, { status: 202 });
      if (u.pathname.endsWith("/jobs/job-reenable"))
        return Response.json(
          job({ id: "job-reenable", type: "extension.enable", status: "succeeded" } as never),
        );
      return undefined;
    };
    await openInstalled([
      installed({
        id: "maps",
        name: "Maps",
        enabled: false,
        disabledReason: "advisory",
        advisoryKey: KEY,
        advisoryAcknowledged: true,
        critical: { reason: "leaked tokens", maxVersion: "1.5.0" },
        hasUpdate: false,
      }),
    ]);
    fireEvent.click(await rowButton("Maps", "Enable"));
    expect(callsTo("/maps/enable")).toHaveLength(0);
    const dialog = await screen.findByRole("dialog", {
      name: "Enable Maps despite a security advisory?",
    });
    expect(within(dialog).getByText(/leaked tokens/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Affects version 1\.5\.0 and earlier/)).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        "An administrator acknowledged this advisory earlier. Enabling Maps applies that earlier acknowledgement.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /despite a security advisory/ })).toBeNull(),
    );
    expect(callsTo("/maps/enable")).toHaveLength(0);
    fireEvent.click(await rowButton("Maps", "Enable"));
    const reopened = await screen.findByRole("dialog", {
      name: "Enable Maps despite a security advisory?",
    });
    fireEvent.click(within(reopened).getByRole("button", { name: "Enable anyway" }));
    await waitFor(() => expect(callsTo("/maps/enable")).toHaveLength(1));
    expect(nth(callsTo("/maps/enable"), 0).init.body).toBeUndefined();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /despite a security advisory/ })).toBeNull(),
    );
  });

  it("asks for confirmation before enabling an extension under a catalogue-only advisory", async () => {
    intercept = (u) => {
      if (u.pathname.endsWith("/maps/enable"))
        return Response.json({ jobId: "job-cat-enable" }, { status: 202 });
      if (u.pathname.endsWith("/jobs/job-cat-enable"))
        return Response.json(
          job({ id: "job-cat-enable", type: "extension.enable", status: "succeeded" } as never),
        );
      return undefined;
    };
    await openInstalled([
      installed({
        id: "maps",
        name: "Maps",
        enabled: false,
        disabledReason: "admin",
        advisoryKey: null,
        advisoryAcknowledged: false,
        critical: { reason: "catalogue block", maxVersion: "1.4.0" },
        hasUpdate: false,
      }),
    ]);
    fireEvent.click(await rowButton("Maps", "Enable"));
    expect(callsTo("/maps/enable")).toHaveLength(0);
    const dialog = await screen.findByRole("dialog", {
      name: "Enable Maps despite a security advisory?",
    });
    expect(within(dialog).getByText(/catalogue block/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Affects version 1\.4\.0 and earlier/)).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        "The platform does not ask for an acknowledgement of this advisory. Enable anyway turns the extension on.",
      ),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(
      within(dialog).getByText(
        "The platform does not ask for an acknowledgement of this advisory. Enable anyway turns the extension on.",
      ),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /despite a security advisory/ })).toBeNull(),
    );
    expect(callsTo("/maps/enable")).toHaveLength(0);
    fireEvent.click(await rowButton("Maps", "Enable"));
    const reopened = await screen.findByRole("dialog", {
      name: "Enable Maps despite a security advisory?",
    });
    fireEvent.click(within(reopened).getByRole("button", { name: "Enable anyway" }));
    await waitFor(() => expect(callsTo("/maps/enable")).toHaveLength(1));
    expect(nth(callsTo("/maps/enable"), 0).init.body).toBeUndefined();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /despite a security advisory/ })).toBeNull(),
    );
  });

  it("shows unavailable advisory text alone, warns when an earlier acknowledgement is superseded, and keeps confirmation text while closing", async () => {
    const wider = "c".repeat(64);
    intercept = (u) => {
      if (u.pathname.endsWith("/maps/enable"))
        return Response.json(
          {
            code: "EXTENSION_ADVISORY_UNACKNOWLEDGED",
            error: "advisory",
            advisory: { key: wider, reason: "newer flaw", maxVersion: null },
          },
          { status: 409 },
        );
      return undefined;
    };
    await openInstalled([
      installed({
        id: "maps",
        name: "Maps",
        enabled: false,
        disabledReason: "advisory",
        advisoryKey: KEY,
        advisoryAcknowledged: true,
        critical: null,
        hasUpdate: false,
      }),
    ]);
    fireEvent.click(await rowButton("Maps", "Enable"));
    const dialog = await screen.findByRole("dialog", {
      name: "Enable Maps despite a security advisory?",
    });
    expect(
      within(dialog).getByText(
        "A security advisory covers the installed version; its text is unavailable right now.",
      ),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(/Security advisory:/)).toBeNull();
    expect(within(dialog).queryByText(/Affects every version\./)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(
      within(dialog).getByText(
        "An administrator acknowledged this advisory earlier. Enabling Maps applies that earlier acknowledgement.",
      ),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /despite a security advisory/ })).toBeNull(),
    );
    fireEvent.click(await rowButton("Maps", "Enable"));
    const reopened = await screen.findByRole("dialog", {
      name: "Enable Maps despite a security advisory?",
    });
    fireEvent.click(within(reopened).getByRole("button", { name: "Enable anyway" }));
    expect(
      await within(reopened).findByText(/The advisory changed while this dialog was open/),
    ).toBeInTheDocument();
    expect(within(reopened).getByText(/newer flaw/)).toBeInTheDocument();
    expect(within(reopened).getByRole("checkbox", { name: /I have read/ })).not.toBeChecked();
    expect(within(reopened).getByRole("button", { name: "Enable anyway" })).toBeDisabled();
  });

  it("pluralises running advisory notices when several extensions are covered", async () => {
    await openInstalled([
      installed({
        id: "alpha",
        name: "Alpha",
        enabled: true,
        advisoryKey: KEY,
        advisoryAcknowledged: false,
        critical: { reason: "flaw a" },
      }),
      installed({
        id: "beta",
        name: "Beta",
        enabled: true,
        advisoryKey: KEY,
        advisoryAcknowledged: false,
        critical: { reason: "flaw b" },
      }),
      installed({
        id: "gamma",
        name: "Gamma",
        enabled: true,
        advisoryKey: null,
        advisoryAcknowledged: false,
        critical: { reason: "cat c" },
      }),
      installed({
        id: "delta",
        name: "Delta",
        enabled: true,
        advisoryKey: null,
        advisoryAcknowledged: false,
        critical: { reason: "cat d" },
      }),
    ]);
    await screen.findByText("Alpha");
    expect(
      screen.getByText(
        "A security advisory covers Alpha, Beta, and they are still running without an administrator's acknowledgement. Disable, update or uninstall them.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "A security advisory covers Gamma, Delta, and they are still running. Disable, update or uninstall them.",
      ),
    ).toBeInTheDocument();
  });

  it("shows the current advisory when the one acknowledged has changed", async () => {
    const wider = "b".repeat(64);
    let enables = 0;
    intercept = (u) => {
      if (!u.pathname.endsWith("/maps/enable")) return undefined;
      enables++;
      const advisory =
        enables === 1
          ? { key: KEY, reason: "credential theft", maxVersion: "1.2.0" }
          : { key: wider, reason: "credential theft in every version", maxVersion: null };
      return enables <= 2
        ? Response.json(
            { code: "EXTENSION_ADVISORY_UNACKNOWLEDGED", error: "advisory", advisory },
            { status: 409 },
          )
        : Response.json({ jobId: "job-enable" }, { status: 202 });
    };
    await openInstalled([ADVISED]);
    fireEvent.click(await rowButton("Maps", "Enable"));
    const dialog = await screen.findByRole("dialog", { name: /despite a security advisory/ });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /I have read this advisory/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Enable anyway" }));
    expect(
      await within(dialog).findByText(/The advisory changed while this dialog was open/),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(/credential theft in every version/)).toBeInTheDocument();
    expect(within(dialog).getByText("Affects every version.")).toBeInTheDocument();
    expect(within(dialog).getByRole("checkbox", { name: /I have read/ })).not.toBeChecked();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /I have read this advisory/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Enable anyway" }));
    await waitFor(() => expect(callsTo("/maps/enable")).toHaveLength(3));
    expect(bodyOf(nth(callsTo("/maps/enable"), 2))).toEqual({ acknowledgeAdvisory: wider });
  });

  it("disables an extension and reports the job's outcome where screen readers hear it", async () => {
    let status = "running";
    intercept = (u) => {
      if (u.pathname.endsWith("/maps/disable"))
        return Response.json({ jobId: "job-disable" }, { status: 202 });
      if (u.pathname.endsWith("/jobs/job-disable"))
        return Response.json(
          job({ id: "job-disable", type: "extension.disable", status } as never),
        );
      return undefined;
    };
    await openInstalled([installed({ id: "maps", name: "Maps", hasUpdate: false })]);
    fireEvent.click(await rowButton("Maps", "Disable"));
    await waitFor(() => expect(callsTo("/maps/disable")).toHaveLength(1));
    const region = screen.getByRole("region", { name: "Extension changes" });
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(await within(region).findByText("Disabling Maps…")).toBeInTheDocument();
    expect(within(row("Maps")).getByText("Change in progress")).toBeInTheDocument();
    status = "succeeded";
    expect(
      await within(region).findByText("Maps is disabled.", {}, { timeout: 3000 }),
    ).toBeInTheDocument();
  });

  it.each([
    ["EXTENSION_RECOVERY_PENDING", 409, /An earlier change to this extension failed/],
    ["EXTENSION_ALREADY_DISABLED", 409, /This extension is already disabled\./],
    ["EXTENSION_NOT_INSTALLED", 404, /This extension is no longer installed/],
    ["EXTENSION_JOB_ACTIVE", 409, /Another change to this extension is queued or running/],
    ["EXTENSION_REVOCATION_UNVERIFIED", 409, /The stored revocation list could not be read\./],
  ])("words the refusal %s for the reader", async (code, status, message) => {
    intercept = (u) =>
      u.pathname.endsWith("/maps/disable")
        ? Response.json({ code, error: "server text" }, { status })
        : undefined;
    await openInstalled([installed({ id: "maps", name: "Maps", hasUpdate: false })]);
    fireEvent.click(await rowButton("Maps", "Disable"));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByText("Maps could not be disabled")).toBeInTheDocument();
  });

  it("keeps a refusal when Installed is reopened", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/maps/disable")
        ? Response.json(
            { code: "EXTENSION_ALREADY_DISABLED", error: "server text" },
            { status: 409 },
          )
        : undefined;
    await openInstalled([installed({ id: "maps", name: "Maps", hasUpdate: false })]);
    fireEvent.click(await rowButton("Maps", "Disable"));
    await screen.findByText("This extension is already disabled.");
    fireEvent.click(screen.getByRole("tab", { name: "Browse" }));
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    expect(await screen.findByText("This extension is already disabled.")).toBeInTheDocument();
  });

  it("keeps notices separate for extensions with the same display name", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/disable")
        ? Response.json(
            { code: "EXTENSION_ALREADY_DISABLED", error: "server text" },
            { status: 409 },
          )
        : undefined;
    await openInstalled([
      installed({ id: "maps", name: "Maps", hasUpdate: false }),
      installed({ id: "maps-other", name: "Maps", hasUpdate: false }),
    ]);
    await screen.findAllByText("Maps");
    fireEvent.click(nth(screen.getAllByRole("button", { name: "Disable" }), 0));
    await screen.findByText("This extension is already disabled.");
    fireEvent.click(nth(screen.getAllByRole("button", { name: "Disable" }), 1));
    await waitFor(() =>
      expect(screen.getAllByText("This extension is already disabled.")).toHaveLength(2),
    );
  });

  it("shows the server's text under a localised title for a refusal it has no words for", async () => {
    intercept = (u) =>
      u.pathname.endsWith("/maps/disable")
        ? Response.json({ code: "SOMETHING_NEW", error: "A new reason" }, { status: 409 })
        : undefined;
    await openInstalled([installed({ id: "maps", name: "Maps", hasUpdate: false })]);
    fireEvent.click(await rowButton("Maps", "Disable"));
    expect(await screen.findByText("Maps could not be disabled")).toBeInTheDocument();
    expect(screen.getByText("A new reason")).toBeInTheDocument();
  });

  it.each([
    ["EXTENSION_ALREADY_ENABLED", /This extension is already enabled/],
    ["EXTENSION_PLATFORM_UNSUPPORTED", /This OpenMapX version cannot run this extension/],
  ])("words the enable refusal %s", async (code, message) => {
    intercept = (u) =>
      u.pathname.endsWith("/maps/enable")
        ? Response.json({ code, error: "server text" }, { status: 409 })
        : undefined;
    await openInstalled([installed({ id: "maps", name: "Maps", enabled: false })]);
    fireEvent.click(await rowButton("Maps", "Enable"));
    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it("words erasures that became pending after opening the uninstall dialog", async () => {
    intercept = (u, i) =>
      i.method === "DELETE" && u.pathname.endsWith("/maps")
        ? Response.json(
            { code: "EXTENSION_ERASURES_PENDING", error: "pending", pendingErasures: 2 },
            { status: 409 },
          )
        : undefined;
    await openInstalled([installed({ id: "maps", name: "Maps", pendingErasures: 0 })]);
    await uninstall(await rowButton("Maps", "Uninstall"));
    expect(
      await screen.findByText(/2 erasure requests for this extension's data/),
    ).toBeInTheDocument();
  });

  it.each([
    ["EXTENSION_INSTALLED", 409, /This extension is installed\. Its data is removed/],
    ["EXTENSION_NOT_RETAINED", 404, /No data of this extension is kept/],
  ])("words the purge refusal %s", async (code, status, message) => {
    intercept = (u) => {
      if (u.pathname.endsWith("/retained"))
        return Response.json({ retained: [{ extensionId: "weather" }] });
      if (u.pathname.endsWith("/weather/purge"))
        return Response.json({ code, error: "server text" }, { status });
      return undefined;
    };
    await openInstalled([]);
    fireEvent.click(await screen.findByRole("button", { name: "Remove data" }));
    const dialog = await screen.findByRole("dialog", { name: /Delete the kept data/ });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /^I understand/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete data" }));
    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it("sends the chosen data option and explains a failed data removal", async () => {
    intercept = (u, i) => {
      if (i.method === "DELETE" && u.pathname.endsWith("/maps"))
        return Response.json({ jobId: "job-remove" }, { status: 202 });
      if (u.pathname.endsWith("/jobs/job-remove"))
        return Response.json(
          job({
            id: "job-remove",
            type: "extension.remove",
            status: "failed",
            error:
              'Database role "maps" is in use: another session, such as a running backup, held a lock on its data',
          } as never),
        );
      if (u.pathname.endsWith("/retained"))
        return Response.json({ retained: [{ extensionId: "maps" }] });
      return undefined;
    };
    await openInstalled([installed({ id: "maps", name: "Maps", hasUpdate: false })]);
    await uninstall(await rowButton("Maps", "Uninstall"), "remove");
    await waitFor(() => expect(deleteCalls()).toHaveLength(1));
    expect(bodyOf(nth(deleteCalls(), 0))).toEqual({ data: "remove" });
    const region = screen.getByRole("region", { name: "Extension changes" });
    expect(await within(region).findByText("Uninstalling Maps failed")).toBeInTheDocument();
    expect(within(region).getByText(/Database role "maps" is in use/)).toBeInTheDocument();
    expect(
      await within(region).findByText(/stays listed under “Data kept from uninstalled extensions”/),
    ).toBeInTheDocument();
  });

  it("refuses keep-data while erasures are pending and offers removal instead", async () => {
    await openInstalled([installed({ id: "maps", name: "Maps", pendingErasures: 1 })]);
    fireEvent.click(await rowButton("Maps", "Uninstall"));
    const dialog = await screen.findByRole("dialog", { name: "Uninstall Maps" });
    expect(within(dialog).getByRole("radio", { name: /^Keep data/ })).toBeDisabled();
    expect(within(dialog).getByText(/1 erasure request for this extension's data/)).toBeVisible();
  });

  it("lists kept data and removes it only after the confirmation", async () => {
    intercept = (u) => {
      if (u.pathname.endsWith("/retained"))
        return Response.json({ retained: [{ extensionId: "weather" }] });
      if (u.pathname.endsWith("/weather/purge"))
        return Response.json({ jobId: "job-purge" }, { status: 202 });
      if (u.pathname.endsWith("/jobs/job-purge"))
        return Response.json(job({ id: "job-purge", status: "running" }));
      return undefined;
    };
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Installed" }));
    const section = await screen.findByRole("region", {
      name: "Data kept from uninstalled extensions",
    });
    fireEvent.click(await within(section).findByRole("button", { name: "Remove data" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete the kept data of weather" });
    const confirm = within(dialog).getByRole("button", { name: "Delete data" });
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    expect(callsTo("/weather/purge")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /^I understand/ }));
    fireEvent.click(confirm);
    await waitFor(() => expect(callsTo("/weather/purge")).toHaveLength(1));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /Delete the kept data/ })).toBeNull(),
    );
    expect(within(section).getByRole("button", { name: "Remove data" })).toBeDisabled();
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

vi.mock(
  "next/navigation",
  async () => (await import("@/test/adminNavigation")).adminNavigationMock,
);
