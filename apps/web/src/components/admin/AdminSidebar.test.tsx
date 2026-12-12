import { en } from "@openmapx/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@/test";
import { AdminSidebar } from "./AdminSidebar";

vi.mock("next/navigation", () => ({ usePathname: () => "/admin/system/services" }));
vi.mock("./attention/useAttention", () => ({
  useAttentionItems: () => ({
    data: [
      { severity: "critical", acknowledgedAt: null },
      { severity: "warning", acknowledgedAt: null },
      { severity: "critical", acknowledgedAt: "2026-11-25T10:00:00Z" },
    ],
  }),
}));
// jsdom lays CSS out at a fixed 1024px viewport, where only the docked desktop
// drawer is displayed; matchMedia has to agree with that layout.
const stubWide = (matches: boolean) =>
  vi.stubGlobal("matchMedia", () => ({
    matches,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
beforeEach(() => stubWide(true));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it.each([true, null])(
  "preserves troubleshooting navigation for admin deployment %s",
  (selfHosted) => {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <AdminSidebar open={true} onClose={() => {}} selfHosted={selfHosted} />
      </NextIntlClientProvider>,
    );
    expect(screen.getByRole("link", { name: "Services", current: "page" })).toHaveAttribute(
      "href",
      "/admin/system/services",
    );
  },
);
it("does not expose host navigation for an explicitly hosted administrator", () => {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AdminSidebar open={true} onClose={() => {}} selfHosted={false} {...{ role: "admin" }} />
    </NextIntlClientProvider>,
  );
  expect(document.querySelector('a[href="/admin/system/services"]')).toBeNull();
  expect(screen.getByRole("link", { name: "Cache" })).toHaveAttribute(
    "href",
    "/admin/system/cache",
  );
});

it("shows privacy casework to full administrators", () => {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AdminSidebar open={true} onClose={() => {}} {...{ role: "admin" }} />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByRole("link", { name: "Privacy requests" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Privacy", expanded: false }));
  expect(screen.getByRole("button", { name: "Privacy" })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("link", { name: "Privacy requests" })).toHaveAttribute(
    "href",
    "/admin/privacy",
  );
});

it("shows the same unacknowledged severity count on Overview", () => {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AdminSidebar open={true} onClose={() => {}} />
    </NextIntlClientProvider>,
  );
  const overview = screen.getAllByRole("link", { name: /Overview/ })[0];
  expect(overview?.querySelector(".MuiChip-colorError")).toHaveTextContent("2");
});

it("closes mobile navigation on an ordinary destination selection", () => {
  stubWide(false);
  const close = vi.fn();
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AdminSidebar open={true} onClose={close} selfHosted={true} />
    </NextIntlClientProvider>,
  );
  document.addEventListener("click", (event) => event.preventDefault(), { once: true });
  const dialog = screen.getByRole("dialog", { name: "Administration" });
  const drawer = within(dialog).getByRole("navigation", { name: "Administration" });
  const link = within(drawer).getByRole("link", { name: "Backups" });
  fireEvent.click(link, { ctrlKey: true });
  expect(close).not.toHaveBeenCalled();
  document.addEventListener("click", (event) => event.preventDefault(), { once: true });
  fireEvent.click(link);
  expect(close).toHaveBeenCalledTimes(1);
});
