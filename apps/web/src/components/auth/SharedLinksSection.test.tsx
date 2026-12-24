import { fireEvent, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import de from "../../../../../packages/i18n/locales/de.json";
import en from "../../../../../packages/i18n/locales/en.json";
import { SharedLinksSection } from "./SharedLinksSection";

const mocks = vi.hoisted(() => ({
  rotate: vi.fn(),
  revoke: vi.fn(),
  query: vi.fn(),
  retry: vi.fn(),
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useShares: () =>
    mocks.query() ?? {
      data: [
        {
          id: "future",
          label: "Future",
          targetType: "list",
          mode: "live",
          createdAt: "2026-01-01T12:00:00Z",
          expiresAt: "2099-01-02T12:00:00Z",
        },
        {
          id: "never",
          label: "Never",
          targetType: "route",
          mode: "snapshot",
          createdAt: "2026-01-01T12:00:00Z",
          expiresAt: null,
        },
        {
          id: "favorites",
          label: "$favorites",
          targetType: "list",
          mode: "live",
          createdAt: "2026-01-01T12:00:00Z",
          expiresAt: null,
        },
        {
          id: "past",
          label: "Past",
          targetType: "list",
          mode: "live",
          createdAt: "2026-01-01T12:00:00Z",
          expiresAt: "2020-01-01T12:00:00Z",
        },
      ],
    },
  useRotateShare: () => ({ mutate: mocks.rotate }),
  useRevokeShare: () => ({ mutate: mocks.revoke }),
}));

describe("SharedLinksSection expiry", () => {
  it.each([
    ["en", en, "Expires", "Never", "Expired"],
    ["de", de, "Läuft ab", "Nie", "Abgelaufen"],
  ] as const)(
    "shows dated, non-expiring and expired links in %s",
    (locale, messages, expiry, never, expired) => {
      render(
        <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">
          <SharedLinksSection />
        </NextIntlClientProvider>,
      );
      const future = screen.getByText("Future").parentElement?.parentElement;
      expect(future?.textContent).toContain(expiry);
      expect(future?.textContent).toContain("2099");
      expect(future?.textContent).not.toContain(expired);
      const permanent = screen.getByText("Never", { selector: "p" }).parentElement?.parentElement;
      expect(permanent?.textContent).toContain(`${expiry}: ${never}`);
      expect(screen.getByText("Past").parentElement?.parentElement?.textContent).toContain(expired);
      // A list every account starts with reads in the reader's language, not as its key.
      expect(screen.queryByText("$favorites")).toBeNull();
      expect(screen.getByText(messages.saved.favorites, { selector: "p" })).toBeTruthy();
    },
  );
});

function section() {
  return (
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <SharedLinksSection />
    </NextIntlClientProvider>
  );
}
it("reserves the empty message for a successful read", () => {
  mocks.query.mockReturnValueOnce({ isPending: true, fetchStatus: "fetching" });
  const view = render(section());
  expect(screen.getByRole("status")).toBeInTheDocument();
  expect(screen.queryByText(en.share.noSharedLinks)).toBeNull();
  mocks.query.mockReturnValueOnce({ isError: true, refetch: mocks.retry });
  view.rerender(section());
  fireEvent.click(screen.getByRole("button", { name: en.common.retry }));
  expect(mocks.retry).toHaveBeenCalledOnce();
  expect(screen.queryByText(en.share.noSharedLinks)).toBeNull();
  mocks.query.mockReturnValueOnce({ data: [], isError: true, refetch: mocks.retry });
  view.rerender(section());
  expect(screen.getByText(en.common.refreshFailed)).toBeInTheDocument();
  expect(screen.queryByText(en.share.noSharedLinks)).toBeNull();
  mocks.query.mockReturnValueOnce({ data: [] });
  view.rerender(section());
  expect(screen.getByText(en.share.noSharedLinks)).toBeInTheDocument();
});
it.each([
  [en.share.rotateLink, mocks.rotate],
  [en.share.revokeLink, mocks.revoke],
] as const)("asks before %s", (label, mutate) => {
  render(section());
  const row = screen.getByText("Future").parentElement;
  if (!row) throw new Error("Missing share row");
  fireEvent.click(within(row).getByRole("button", { name: label }));
  expect(mutate).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: /Future/ })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: en.common.cancel })).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: label }));
  expect(mutate).toHaveBeenCalledWith("future", expect.anything());
});
