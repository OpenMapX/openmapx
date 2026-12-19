import { en } from "@openmapx/i18n";
import { NextIntlClientProvider } from "next-intl";
import { useContext } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AdminDraftProvider } from "@/components/admin/AdminDraftProvider";
import { AdminDraftContext, useBindAdminDraftOwner } from "@/lib/admin/adminDraftContext";
import { cleanup, createQueryWrapper, fireEvent, render, screen, waitFor } from "@/test";
import { adminTestHistory } from "@/test/adminNavigation";
import { AdminSearch } from "./AdminSearch";

vi.mock(
  "next/navigation",
  async () => (await import("@/test/adminNavigation")).adminNavigationMock,
);
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://api.test" }),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
function mount(role = "admin") {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AdminSearch role={role} actorId="actor-a" selfHosted={true} />
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
}
it("keeps the shortcut out of active navigation drawers and confirmation dialogs", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  mount();
  render(<div role="dialog" aria-modal="true" aria-label="Confirm" />);
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(fetch).not.toHaveBeenCalled();
});

it("loads metadata only on open and navigates by keyboard without executing an operation", async () => {
  const fetch = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) =>
    String(input).endsWith("/settings")
      ? Response.json({
          groups: [
            {
              id: "email",
              label: "Email",
              settings: [
                {
                  group: "email",
                  key: "smtp.host",
                  label: "SMTP host",
                  type: "string",
                  secret: false,
                  value: "private-host",
                  source: "database",
                  envOverride: false,
                },
              ],
            },
          ],
        })
      : Response.json({ error: "unavailable" }, { status: 503 }),
  );
  vi.stubGlobal("fetch", fetch);
  adminTestHistory.reset("/admin");
  const navigate = vi.spyOn(adminTestHistory, "push");
  mount();
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  const input = await screen.findByRole("combobox");
  // The catalogue names a known setting; the server's English label is only a fallback.
  fireEvent.change(input, { target: { value: "smtp.host" } });
  await screen.findByRole("option", { name: /^Host/ });
  expect(screen.queryByRole("option", { name: /SMTP host/ })).toBeNull();
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() =>
    expect(navigate).toHaveBeenCalledWith("/admin/settings/email?field=smtp.host"),
  );
  expect(fetch.mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
  expect(screen.queryByText("private-host")).toBeNull();
});
it("offers no search or metadata requests for a non-administrator", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  mount("user");
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Search administration" })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});
it("hands focus to the backup age when closing search on the backups page", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ error: "unavailable" }, { status: 503 }));
  adminTestHistory.reset("/admin/system/backups");
  const navigate = vi.spyOn(adminTestHistory, "push");
  mount();
  render(<section id="backup-retention" tabIndex={-1} aria-label="Maximum backup age" />);
  const age = screen.getByRole("region", { name: "Maximum backup age" });
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  const input = await screen.findByRole("combobox");
  fireEvent.change(input, { target: { value: "backup expiry" } });
  await screen.findByRole("option", { name: /^Backup retention/ });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(age).toHaveFocus());
  expect(navigate).toHaveBeenCalledWith("/admin/system/backups#backup-retention", {
    scroll: false,
  });
});
it("removes search before requesting metadata after a confirmed role change", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  function Shell() {
    useBindAdminDraftOwner({ apiUrl: "http://api.test", actorId: "actor-a", role: "admin" });
    const store = useContext(AdminDraftContext);
    return (
      <>
        <button
          type="button"
          onClick={() =>
            store?.observeSession({
              data: {
                user: { id: "actor-a", role: "user" },
                session: { id: "session-a" },
              },
              isPending: false,
            })
          }
        >
          Change role
        </button>
        <AdminSearch {...{ role: "admin" }} actorId="actor-a" selfHosted={true} />
      </>
    );
  }
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AdminDraftProvider>
        <Shell />
      </AdminDraftProvider>
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
  expect(await screen.findByRole("button", { name: "Search administration" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Change role" }));
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  expect(screen.queryByRole("button", { name: "Search administration" })).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps hosted search independent of host inventories and clears a previous query on reopen", async () => {
  const fetch = vi.fn(async () => Response.json({ error: "unavailable" }, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AdminSearch {...{ role: "admin" }} actorId="actor" selfHosted={false} />
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  const field = await screen.findByRole("combobox");
  fireEvent.change(field, { target: { value: "backups" } });
  await screen.findByText(/Some results are unavailable/);
  expect(screen.queryByRole("option", { name: /^Backups/ })).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  expect(await screen.findByRole("combobox")).toHaveValue("");
});
