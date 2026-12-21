import { afterEach, expect, it, vi } from "vitest";
import { cleanup, createQueryWrapper, fireEvent, render, screen, waitFor } from "@/test";
import { savedEmailProvider } from "./EmailSettingsSection";
import { SystemSettings } from "./SystemSettings";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://api.test" }),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const fields = [
  ["email.fromAddress", "common", "From Address", "sender@example.test", false],
  ["emaillabs.appKey", "emaillabs", "App Key", "***", true],
  ["emaillabs.secretKey", "emaillabs", "Secret Key", "***", true],
  ["emaillabs.smtpAccount", "emaillabs", "SMTP Account", "account", false],
  ["lettermint.apiToken", "lettermint", "API Token", "***", true],
  ["smtp.host", "smtp", "Host", "smtp.example.test", false],
].map(([key, subgroup, label, value, secret]) => ({
  group: "email",
  key,
  subgroup,
  label,
  value,
  secret,
  type: "string",
  source: "database",
  envOverride: false,
}));
function mount(focusKey?: string) {
  const groups = [{ id: "email", label: "Email", settings: fields }];
  const fetch = vi.fn(async (_input: unknown, init: unknown) =>
    (init as RequestInit | undefined)?.method === "PATCH"
      ? Response.json({ ok: true, groups })
      : Response.json({ groups }),
  );
  vi.stubGlobal("fetch", fetch);
  render(
    <SystemSettings
      showHeader={false}
      showTransfer={false}
      focusKey={focusKey}
      sections={[{ id: "email", groupId: "email", label: "Email", defaultExpanded: true }]}
    />,
    { wrapper: createQueryWrapper() },
  );
  return fetch;
}
it("keeps the existing provider priority without an exclusive provider setting", () => {
  expect(
    savedEmailProvider({
      "emaillabs.appKey": "***",
      "emaillabs.secretKey": "***",
      "emaillabs.smtpAccount": "account",
      "lettermint.apiToken": "***",
    }),
  ).toBe("emaillabs");
  expect(
    savedEmailProvider({
      "emaillabs.appKey": "***",
      "emaillabs.secretKey": "***",
      "lettermint.apiToken": "***",
    }),
  ).toBe("lettermint");
  expect(savedEmailProvider({})).toBe("smtp");
});
it("opens a collapsed SMTP provider and focuses its search result", async () => {
  mount("smtp.host");
  await waitFor(() => expect(screen.getByLabelText("Host")).toHaveFocus());
  expect(screen.getByText(/Saved provider: EmailLabs/)).toBeInTheDocument();
});
it("distinguishes the default provider from a configured provider and explains the test recipient", async () => {
  const settings = fields
    .filter((field) => field.subgroup === "smtp")
    .map((field) => ({ ...field, value: "" }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ groups: [{ id: "email", label: "Email", settings }] })),
  );
  render(<SystemSettings showHeader={false} showTransfer={false} flatSections />, {
    wrapper: createQueryWrapper(),
  });
  expect(await screen.findByText("Needs setup")).toBeVisible();
  expect(screen.queryByText(/Saved provider: SMTP/)).toBeNull();
  expect(screen.getByText(/your account.*saved email settings/i)).toBeVisible();
  expect(screen.getByRole("button", { name: "Test saved settings" })).toHaveAccessibleDescription(
    /Unsaved changes are ignored/,
  );
});
it("preserves explicit edits when a provider closes and skips unchanged masked credentials", async () => {
  const fetch = mount();
  fireEvent.change(await screen.findByLabelText("App Key"), { target: { value: "typed-key" } });
  fireEvent.click(screen.getByText("EmailLabs (priority 1)"));
  fireEvent.click(screen.getByRole("button", { name: "Save Email" }));
  await waitFor(() =>
    expect(
      fetch.mock.calls.some((call) => (call[1] as RequestInit | undefined)?.method === "PATCH"),
    ).toBe(true),
  );
  const request = fetch.mock.calls.find(
    (call) => (call[1] as RequestInit | undefined)?.method === "PATCH",
  );
  expect(JSON.parse(String((request?.[1] as RequestInit).body))).toEqual({
    "emaillabs.appKey": "typed-key",
  });
});

it("expands an unselected provider when its stored secret cannot be read", async () => {
  const settings = fields.map((field) =>
    field.subgroup === "lettermint" ? { ...field, unreadable: true } : field,
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ groups: [{ id: "email", label: "Email", settings }] })),
  );
  render(<SystemSettings showHeader={false} showTransfer={false} flatSections />, {
    wrapper: createQueryWrapper(),
  });
  const token = await screen.findByLabelText("API Token");
  expect(token.closest("details")).toHaveAttribute("open");
  expect(token).toHaveAttribute("type", "password");
  expect(token).toHaveAccessibleDescription(/current secrets key cannot decrypt/);
});

it("reopens the saved provider on a failed test without saving the draft", async () => {
  const groups = [{ id: "email", label: "Email", settings: fields }];
  const methods: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: unknown, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      return init?.method === "POST"
        ? Response.json({ error: "unavailable" }, { status: 500 })
        : Response.json({ groups });
    }),
  );
  render(<SystemSettings showHeader={false} showTransfer={false} flatSections />, {
    wrapper: createQueryWrapper(),
  });
  const account = await screen.findByLabelText("SMTP Account");
  fireEvent.change(account, { target: { value: "changed" } });
  fireEvent.click(screen.getByText("EmailLabs (priority 1)"));
  await waitFor(() => expect(account.closest("details")).not.toHaveAttribute("open"));
  fireEvent.click(screen.getByRole("button", { name: "Test saved settings" }));
  await screen.findByText(/Could not send the test email/);
  expect(account.closest("details")).toHaveAttribute("open");
  expect(account).toHaveValue("changed");
  expect(methods).not.toContain("PATCH");
});
