import { en } from "@openmapx/i18n";
import { NextIntlClientProvider } from "next-intl";
import { useContext } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { AdminDraftProvider } from "@/components/admin/AdminDraftProvider";
import { AdminDraftContext } from "@/lib/admin/adminDraftContext";
import { act, cleanup, createQueryWrapper, fireEvent, render, screen, within } from "@/test";
import { adminTestHistory } from "@/test/adminNavigation";
import { AdminLayout } from "./AdminLayout";

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));
vi.mock("./attention/useAttention", () => ({ useAttentionItems: () => ({ data: [] }) }));
vi.mock(
  "next/navigation",
  async () => (await import("@/test/adminNavigation")).adminNavigationMock,
);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it.each([false, null])("guards direct host-topic entry for deployment %s", (selfHosted) => {
  adminTestHistory.reset("/admin/system/deployment");
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AdminLayout
        user={{ id: "admin", name: "Example", email: "admin@example.test", role: "admin" }}
        selfHosted={selfHosted}
      >
        <button type="button">Host mutation</button>
      </AdminLayout>
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
  if (selfHosted === false) {
    expect(screen.queryByRole("link", { name: "Deployment", hidden: true })).toBeNull();
    expect(screen.queryByRole("button", { name: "Host mutation" })).toBeNull();
    expect(screen.getAllByRole("link", { name: "Cache" }).length).toBeGreaterThan(0);
  } else expect(screen.getByRole("button", { name: "Host mutation" })).toBeInTheDocument();
});
it("retires the admin view and navigation after a confirmed authority change", async () => {
  function Child() {
    const store = useContext(AdminDraftContext);
    return (
      <button
        type="button"
        onClick={() =>
          store?.observeSession({
            data: { user: { id: "admin", role: "user" }, session: { id: "session" } },
            isPending: false,
          })
        }
      >
        Change authority
      </button>
    );
  }
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AdminDraftProvider>
        <AdminLayout
          user={{ id: "admin", name: "Example", email: "admin@example.test", role: "admin" }}
          selfHosted={true}
        >
          <Child />
        </AdminLayout>
      </AdminDraftProvider>
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
  fireEvent.click(await screen.findByRole("button", { name: "Change authority" }));
  expect(screen.queryByRole("button", { name: "Change authority" })).toBeNull();
  expect(screen.queryByRole("button", { name: "System" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Administration jobs" })).toBeNull();
  expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
});
it("keeps the desktop sidebar preference independent of mobile drawer navigation", () => {
  let wide = true;
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", () => ({
    get matches() {
      return wide;
    },
    addEventListener: (_name: string, fn: () => void) => {
      listeners.add(fn);
    },
    removeEventListener: (_name: string, fn: () => void) => {
      listeners.delete(fn);
    },
  }));
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AdminLayout
        user={{ id: "admin", name: "Example", email: "admin@example.test", role: "admin" }}
        selfHosted={true}
      >
        <div>Page</div>
      </AdminLayout>
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
  const toggle = screen.getByRole("button", { name: "Toggle navigation" });
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  act(() => {
    wide = false;
    for (const listener of listeners) listener();
  });
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  const drawer = document.querySelector<HTMLElement>(".MuiDrawer-modal") as HTMLElement;
  const link = within(drawer).getByRole("link", { name: "Overview", hidden: true });
  document.addEventListener("click", (event) => event.preventDefault(), { once: true });
  fireEvent.click(link);
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  act(() => {
    wide = true;
    for (const listener of listeners) listener();
  });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  act(() => {
    wide = false;
    for (const listener of listeners) listener();
  });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
});

it("server-renders the desktop sidebar open without a hydration width shift", () => {
  const Wrapper = createQueryWrapper();
  const markup = renderToStaticMarkup(
    <Wrapper>
      <NextIntlClientProvider locale="en" messages={en}>
        <AdminLayout
          user={{ id: "admin", name: "Example", email: "admin@example.test", role: "admin" }}
          selfHosted={true}
        >
          <div>Page</div>
        </AdminLayout>
      </NextIntlClientProvider>
    </Wrapper>,
  );
  expect(markup).toContain('aria-expanded="true"');
});

it("links hosted Data operators to available Data topics", () => {
  adminTestHistory.reset("/admin/data/osm");
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AdminLayout
        user={{ id: "admin", name: "Example", email: "admin@example.test", role: "admin" }}
        selfHosted={false}
      >
        <button type="button">Host mutation</button>
      </AdminLayout>
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
  expect(screen.queryByRole("button", { name: "Host mutation" })).toBeNull();
  expect(screen.queryByRole("button", { name: "System", expanded: true })).toBeNull();
  for (const name of ["Transit", "Coverage & freshness"]) {
    expect(screen.getAllByRole("link", { name })).toHaveLength(2);
  }
});

it("follows deep links and reveals the new group on client navigation without loading a default topic", () => {
  adminTestHistory.reset("/admin/system/services/api");
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AdminLayout
        user={{ id: "admin", name: "Example", email: "admin@example.test", role: "admin" }}
        selfHosted
      >
        <div>Page</div>
      </AdminLayout>
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
  const nav = () => within(screen.getByRole("navigation", { name: "Administration" }));
  expect(nav().getByRole("link", { current: "page" })).toHaveAttribute(
    "href",
    "/admin/system/services",
  );
  fireEvent.click(nav().getByRole("button", { name: "Settings" }));
  expect(nav().getByRole("link", { name: "Email" })).toHaveAttribute(
    "href",
    "/admin/settings/email",
  );
  expect(adminTestHistory.read()).toBe("/admin/system/services/api");
  act(() => adminTestHistory.push("/admin/data/transit"));
  expect(nav().getByRole("link", { current: "page" })).toHaveAttribute(
    "href",
    "/admin/data/transit",
  );
  act(() => adminTestHistory.back());
  expect(nav().getByRole("link", { current: "page" })).toHaveAttribute(
    "href",
    "/admin/system/services",
  );
});
