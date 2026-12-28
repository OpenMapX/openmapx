import { afterEach, expect, it, vi } from "vitest";
import {
  cleanup,
  createQueryWrapper,
  createTestQueryClient,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test";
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
      if (init?.method === "PATCH") return Response.json({ ok: true, groups });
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
  expect(screen.getByText("Check settings")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(screen.queryByText(/Could not send the test email/)).toBeNull());
  expect(screen.queryByText("Check settings")).toBeNull();
});

it.each([
  [
    500,
    {
      error: "Failed to send test email",
      details: "Invalid login: 535 5.7.8 Error: authentication failed",
    },
    "Invalid login: 535 5.7.8 Error: authentication failed",
  ],
  [400, { error: "SMTP host is not configured" }, "SMTP host is not configured"],
])("shows why the test email was not sent (%s)", async (status, body, reason) => {
  const groups = [{ id: "email", label: "Email", settings: fields }];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: unknown, init?: RequestInit) =>
      init?.method === "POST" ? Response.json(body, { status }) : Response.json({ groups }),
    ),
  );
  render(<SystemSettings showHeader={false} showTransfer={false} flatSections />, {
    wrapper: createQueryWrapper(),
  });
  fireEvent.click(await screen.findByRole("button", { name: "Test saved settings" }));
  expect(await screen.findByText(reason)).toBeVisible();
});

it("forgets the SMTP test and ignores its late failure after saving EmailLabs credentials", async () => {
  const cache = createTestQueryClient();
  let resolveLate!: (response: Response) => void;
  const late = new Promise<Response>((resolve) => {
    resolveLate = resolve;
  });
  let sent = 0,
    saved = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === "POST") {
        sent++;
        return sent === 2 ? late : Response.json({ ok: true, message: "sent" });
      }
      const patch = init?.method === "PATCH";
      if (patch) saved = true;
      const settings = fields
        .filter((field) => field.subgroup !== "lettermint")
        .map((field) =>
          !saved && field.key === "emaillabs.appKey" ? { ...field, value: "" } : field,
        );
      return Response.json({
        ...(patch ? { ok: true } : {}),
        groups: [{ id: "email", label: "Email", settings }],
      });
    }),
  );
  render(<SystemSettings showHeader={false} showTransfer={false} flatSections />, {
    wrapper: createQueryWrapper(cache),
  });
  await screen.findByText("Saved provider: SMTP");
  const test = () => fireEvent.click(screen.getByRole("button", { name: "Test saved settings" }));
  test();
  await screen.findByText("Test email sent");
  test();
  await waitFor(() => expect(sent).toBe(2));
  fireEvent.click(screen.getByText("EmailLabs (priority 1)"));
  fireEvent.change(screen.getByLabelText("App Key"), { target: { value: "new-key" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText("Saved provider: EmailLabs");
  expect(screen.queryByText("Test email sent")).toBeNull();
  test();
  await screen.findByText("Test email sent");
  resolveLate(Response.json({ error: "unavailable" }, { status: 500 }));
  await waitFor(() => expect(cache.isMutating()).toBe(0));
  expect(screen.getByText("Test email sent")).toBeVisible();
  expect(screen.queryByText("Check settings")).toBeNull();
  expect(screen.queryByText(/Could not send the test email/)).toBeNull();
});
