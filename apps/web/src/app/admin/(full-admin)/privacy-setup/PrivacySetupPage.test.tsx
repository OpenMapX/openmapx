// @vitest-environment jsdom

import { afterEach, expect, it, vi } from "vitest";
import { createQueryWrapper, fireEvent, nth, render, screen, waitFor, within } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://test.local" }),
}));

import { PrivacySetupPage } from "./PrivacySetupPage";

const fetchMock = vi.fn((...args: unknown[]) => {
  const url = String(args[0]);
  if (url.endsWith("/api/admin/settings")) {
    return Promise.resolve(
      new Response(
        JSON.stringify({
          groups: [
            {
              id: "legal",
              label: "Legal",
              settings: [
                {
                  group: "legal",
                  subgroup: "operator",
                  key: "legal.controller.name",
                  label: "Controller name",
                  type: "string",
                  secret: false,
                  value: "Example GmbH",
                  source: "database",
                  envOverride: false,
                },
                {
                  group: "legal",
                  subgroup: "retention",
                  key: "retention.privacyCaseDays",
                  label: "Case retention",
                  type: "number",
                  secret: false,
                  value: 1095,
                  source: "default",
                  envOverride: false,
                },
                {
                  group: "legal",
                  subgroup: "sources",
                  key: "legal.privacySources",
                  label: "Privacy sources",
                  type: "object",
                  secret: false,
                  value: [],
                  source: "default",
                  envOverride: false,
                },
              ],
            },
            {
              id: "email",
              label: "Email",
              settings: [
                {
                  group: "email",
                  subgroup: "common",
                  key: "email.fromAddress",
                  label: "From address",
                  type: "string",
                  secret: false,
                  value: "privacy@example.com",
                  source: "env",
                  envVar: "EMAIL_FROM_ADDRESS",
                  envOverride: true,
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
  }
  throw new Error(`Unexpected request: ${url}`);
});

vi.stubGlobal("fetch", fetchMock);

afterEach(() => {
  fetchMock.mockClear();
});

it("groups setup fields and preserves environment locks without a release review step", async () => {
  render(<PrivacySetupPage />, { wrapper: createQueryWrapper() });

  expect(await screen.findByRole("heading", { name: "privacySetup.title" })).toBeInTheDocument();
  expect(
    await screen.findByRole("heading", { name: /privacySetup.steps.operator.title/ }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("heading", { name: /privacySetup.steps.notifications.title/ }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("heading", { name: /privacySetup.steps.retention.title/ }),
  ).toBeInTheDocument();
  expect(screen.queryByText("privacySetup.steps.reviews.title")).toBeNull();

  expect(screen.queryByLabelText("privacySetup.settings.email.fromAddress.label")).toBeNull();
  expect(screen.getByRole("link", { name: "privacySetup.openEmailSettings" })).toHaveAttribute(
    "href",
    "/admin/settings/email",
  );

  fireEvent.change(screen.getByLabelText("privacySetup.settings.legal.controller.name.label"), {
    target: { value: "Updated GmbH" },
  });
  fireEvent.click(nth(screen.getAllByRole("button", { name: "privacySetup.editor.save" }), 0));
  await waitFor(() =>
    expect(
      fetchMock.mock.calls.some(
        ([, init]) => (init as RequestInit | undefined)?.method === "PATCH",
      ),
    ).toBe(true),
  );
  expect(
    fetchMock.mock.calls.every(([input]) => String(input).endsWith("/api/admin/settings")),
  ).toBe(true);
});

it("saves an edited source declaration", async () => {
  render(<PrivacySetupPage />, { wrapper: createQueryWrapper() });
  fireEvent.click(
    await screen.findByRole("button", { name: /privacySetup.steps.retention.title/ }),
  );
  const source = '[{"title":"Regulator","url":"https://example.test/privacy"}]';
  const sourceEditor = await screen.findByLabelText(
    "privacySetup.settings.legal.privacySources.label",
  );
  fireEvent.change(sourceEditor, {
    target: { value: source },
  });
  expect(screen.getByLabelText("privacySetup.settings.legal.privacySources.label")).toHaveValue(
    source,
  );

  const retentionPanel = sourceEditor.closest(".MuiAccordion-root");
  expect(retentionPanel).not.toBeNull();
  fireEvent.click(
    within(retentionPanel as HTMLElement).getByRole("button", {
      name: "privacySetup.editor.save",
    }),
  );
  await waitFor(() =>
    expect(
      fetchMock.mock.calls.some(([, init]) => {
        if ((init as RequestInit | undefined)?.method !== "PATCH") return false;
        const body = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
        return JSON.stringify(body["legal.privacySources"]) === source;
      }),
    ).toBe(true),
  );
});

it("jumps to the open section in checklist order and focuses it again after collapse", async () => {
  render(<PrivacySetupPage />, { wrapper: createQueryWrapper() });
  const retention = await screen.findByRole("button", {
    name: /privacySetup.steps.retention.title/,
  });
  const link = screen.getByRole("link", { name: /privacySetup.steps.retention.title/ });
  const headings = screen
    .getAllByRole("heading")
    .map((h) => h.textContent)
    .filter((text) => text?.includes("privacySetup.steps."));
  expect(headings).toEqual(
    ["operator", "notifications", "retention"].map((id) =>
      expect.stringContaining(`privacySetup.steps.${id}.title`),
    ),
  );
  fireEvent.click(link);
  await waitFor(() => expect(retention).toHaveFocus());
  expect(retention).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(retention);
  expect(retention).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(link);
  await waitFor(() => expect(retention).toHaveAttribute("aria-expanded", "true"));
  expect(retention).toHaveFocus();
  window.history.replaceState(null, "", window.location.pathname);
});

it("keeps the notification step reachable when the operator settings read fails", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 500 }));
  render(<PrivacySetupPage />, { wrapper: createQueryWrapper() });
  await screen.findByText("privacySetup.editor.loadFailed");
  fireEvent.click(screen.getByRole("link", { name: "privacySetup.steps.notifications.title" }));
  const heading = screen.getByRole("heading", { name: "privacySetup.steps.notifications.title" });
  await waitFor(() => expect(heading).toHaveFocus());
  expect(screen.getByRole("link", { name: "privacySetup.openEmailSettings" })).toHaveAttribute(
    "href",
    "/admin/settings/email",
  );
  window.history.replaceState(null, "", window.location.pathname);
});
