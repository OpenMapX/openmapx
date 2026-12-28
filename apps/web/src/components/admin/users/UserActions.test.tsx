import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AdminDraftProvider } from "@/components/admin/AdminDraftProvider";
import { adminReauthStorageKey } from "@/lib/admin/adminReauthentication";
import { useAdminDraft } from "@/lib/admin/useAdminDraft";
import { act, cleanup, createTestQueryClient, fireEvent, render, screen, waitFor } from "@/test";
import { adminTestHistory } from "@/test/adminNavigation";
import { BanUserDialog } from "./BanUserDialog";
import { CreateUserDialog } from "./CreateUserDialog";
import { UserDetail } from "./UserDetail";
import { UserList } from "./UserList";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const mocks = vi.hoisted(() => ({
  sessions: vi.fn(),
  revoke: vi.fn(),
  revokeAll: vi.fn(),
  remove: vi.fn(),
  role: vi.fn(),
  update: vi.fn(),
  unban: vi.fn(),
  impersonate: vi.fn(),
  create: vi.fn(),
  ban: vi.fn(),
  list: vi.fn(),
  toast: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("@openmapx/core", async () => ({
  ...(await vi.importActual<typeof import("@openmapx/core")>("@openmapx/core")),
  authClient: {
    useSession: () => ({ data: { user: { id: "admin-a", role: "admin" } } }),
    admin: {
      createUser: mocks.create,
      banUser: mocks.ban,
      listUsers: mocks.list,
      listUserSessions: mocks.sessions,
      revokeUserSession: mocks.revoke,
      revokeUserSessions: mocks.revokeAll,
      removeUser: mocks.remove,
      setRole: mocks.role,
      updateUser: mocks.update,
      unbanUser: mocks.unban,
      impersonateUser: mocks.impersonate,
    },
  },
}));
vi.mock("@openmapx/core/api-admin-sdk", async () => ({
  ...(await vi.importActual<typeof import("@openmapx/core/api-admin-sdk")>(
    "@openmapx/core/api-admin-sdk",
  )),
  createAdminAccount: mocks.create,
  getAdminAuthPolicy: vi.fn(async () => ({
    status: 200,
    data: {
      active: {
        emailVerificationRequired: true,
        sessionDurationHours: 24,
        twoFaEnabled: true,
        passwordMinLength: 12,
        activationVersion: 1,
        revision: "a".repeat(64),
      },
      pending: {},
      ownership: {
        emailVerificationRequired: "default",
        sessionDurationHours: "default",
        twoFaEnabled: "default",
        passwordMinLength: "database",
      },
    },
  })),
  changeAdminAccountRole: mocks.role,
  completeAdminReauthentication: vi.fn(async () => ({ status: 200, data: { completed: true } })),
  getAdminAccountDelivery: vi.fn(async () => ({ status: 200, data: { latest: null } })),
}));
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin-a.test" }),
}));
vi.mock("next/navigation", async () => ({
  ...(await import("@/test/adminNavigation")).adminNavigationMock,
  useRouter: () => ({
    push: (url: string) => {
      mocks.push(url);
      adminTestHistory.push(url);
    },
    refresh: mocks.refresh,
  }),
}));
vi.mock("../shared/AdminToast", () => ({ useAdminToast: () => mocks.toast }));
const caches: ReturnType<typeof createTestQueryClient>[] = [];
function mount(child: React.ReactNode) {
  const cache = createTestQueryClient();
  caches.push(cache);
  return Object.assign(render(<QueryClientProvider client={cache}>{child}</QueryClientProvider>), {
    cache,
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  for (const key of [
    "sessions",
    "revoke",
    "revokeAll",
    "remove",
    "role",
    "update",
    "unban",
    "impersonate",
  ] as const)
    mocks[key].mockResolvedValue({
      status: 403,
      data: { error: "Account action failed", code: "FORBIDDEN" },
      error: { code: "FORBIDDEN", message: "synthetic private error" },
    });
  mocks.list.mockResolvedValue({
    data: null,
    error: { code: "SERVICE_UNAVAILABLE", message: "synthetic provider diagnostic" },
  });
  mocks.create.mockResolvedValue({
    status: 400,
    data: { error: "Account action failed", code: "INVALID_PASSWORD" },
    error: { code: "INVALID_PASSWORD", message: "synthetic provider diagnostic" },
  });
  mocks.ban.mockResolvedValue({
    data: null,
    error: { code: "LAST_ADMIN_REQUIRED", message: "synthetic provider diagnostic" },
  });
});
afterEach(() => {
  cleanup();
  for (const cache of caches.splice(0)) cache.clear();
});
it("keeps creation input and dialog open when Better Auth resolves an error", async () => {
  const close = vi.fn();
  mount(<CreateUserDialog open onClose={close} />);
  fireEvent.change(screen.getByLabelText("Full name"), { target: { value: "Synthetic user" } });
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "synthetic@example.test" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "synthetic-password" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create" })));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Password")).toHaveValue("synthetic-password");
  expect(mocks.toast).not.toHaveBeenCalled();
});
it("says that the address of a new account is already in use", async () => {
  mocks.create.mockResolvedValue({
    status: 400,
    data: { error: "Account action failed", code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL" },
  });
  mount(<CreateUserDialog open onClose={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("Full name"), { target: { value: "Synthetic user" } });
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "taken@example.test" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create" })));
  expect(await screen.findByText("An account with this email already exists.")).toBeVisible();
});
it("says that an address is invalid before asking the server", async () => {
  mount(<CreateUserDialog open onClose={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("Full name"), { target: { value: "Synthetic user" } });
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "person@example" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create" })));
  expect(screen.getByLabelText("Email")).toHaveAccessibleDescription(
    "This email address is not valid.",
  );
  expect(mocks.create).not.toHaveBeenCalled();
});
it("asks for the password length this instance requires", async () => {
  mount(<CreateUserDialog open onClose={vi.fn()} />);
  expect(await screen.findByText(/Optional, 12–128 characters/)).toBeVisible();
  fireEvent.change(screen.getByLabelText("Full name"), { target: { value: "Synthetic user" } });
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "synthetic@example.test" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "eleven-char" } });
  expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "twelve-chars" } });
  expect(screen.getByRole("button", { name: "Create" })).toBeEnabled();
});
it("does not close or celebrate a rejected ban", async () => {
  const close = vi.fn();
  mount(<BanUserDialog user={subject} onClose={close} />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Ban user" })));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(close).not.toHaveBeenCalled();
  expect(mocks.toast).not.toHaveBeenCalled();
});

it("asks for a sign-in with the second factor when the server requires one", async () => {
  mocks.ban.mockResolvedValue({
    data: null,
    error: { status: 403, code: "TWO_FACTOR_REQUIRED", message: "synthetic provider diagnostic" },
  });
  mount(<BanUserDialog user={subject} onClose={vi.fn()} />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Ban user" })));
  expect(await screen.findByText(/password and second factor, or with a passkey/)).toBeVisible();
});

it("shows a read failure instead of a successful empty account list", async () => {
  mount(<UserList />);
  await screen.findByText(/Could not load accounts/);
  expect(screen.queryByText("No users found")).not.toBeInTheDocument();
});
it("shows a failed detail read instead of claiming the account is absent", async () => {
  mount(<UserDetail userId="subject-a" />);
  await screen.findByText(/Could not load this account/);
  expect(screen.queryByText("User not found.")).not.toBeInTheDocument();
});

const subject = {
  id: "subject-a",
  name: "Synthetic account",
  email: "subject@example.test",
  role: "user",
  emailVerified: false,
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: "2026-10-01T00:00:00Z",
};
function goodList() {
  mocks.list.mockResolvedValue({ data: { users: [subject], total: 1 }, error: null });
}
it("retains an unsaved name when returning to the profile", async () => {
  goodList();
  mount(<UserDetail userId={subject.id} />);
  fireEvent.change(await screen.findByLabelText("Full name"), { target: { value: "Edited name" } });
  fireEvent.click(screen.getByRole("tab", { name: "Accounts" }));
  fireEvent.click(screen.getByRole("tab", { name: "Profile" }));
  expect(screen.getByLabelText("Full name")).toHaveValue("Edited name");
  expect(mocks.update).not.toHaveBeenCalled();
});
it("retains confirmed rows when a later list read fails", async () => {
  goodList();
  const view = mount(<UserList />);
  await screen.findByText(subject.email);
  mocks.list.mockResolvedValue({ data: null, error: { code: "FORBIDDEN" } });
  await act(async () => {
    await view.cache.invalidateQueries();
  });
  expect(await screen.findByText(/Could not load accounts/)).toBeVisible();
  expect(screen.getByText(subject.email)).toBeVisible();
});
it("leaves the selected deletion open and row intact after a resolved deletion error", async () => {
  goodList();
  mount(<UserList />);
  await screen.findByText(subject.email);
  fireEvent.click(screen.getByLabelText("User actions"));
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(mocks.remove).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "You do not have permission to perform this account action.",
  );
  expect(screen.getByRole("dialog")).toBeVisible();
  expect(screen.getByText(subject.email)).toBeInTheDocument();
  expect(mocks.push).not.toHaveBeenCalled();
});
it("names the user ID of accounts without an address, also before a deletion", async () => {
  const users = ["11", "12"].map((id) => ({
    ...subject,
    id: `mapper-${id}`,
    email: `${id}@osm.invalid`,
  }));
  mocks.list.mockResolvedValue({ data: { users, total: 2 }, error: null });
  mount(<UserList />);
  expect(await screen.findByText("No email address, user ID mapper-11")).toBeVisible();
  expect(screen.getByText("No email address, user ID mapper-12")).toBeVisible();
  fireEvent.click(screen.getAllByLabelText("User actions")[1] as HTMLElement);
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  expect(screen.getByRole("dialog")).toHaveTextContent(
    "Permanently delete Synthetic account (No email address, user ID mapper-12)?",
  );
});
it("names the user ID of an account without an address before it is banned or deleted from its page", async () => {
  const mapper = { ...subject, id: "mapper-11", email: "11@osm.invalid" };
  mocks.list.mockResolvedValue({ data: { users: [mapper], total: 1 }, error: null });
  mount(<UserDetail userId={mapper.id} />);
  const identity = "No email address, user ID mapper-11";
  fireEvent.click(await screen.findByRole("button", { name: "Ban" }));
  expect(screen.getByRole("dialog")).toHaveTextContent(identity);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: "Delete account" }));
  expect(screen.getByRole("dialog")).toHaveTextContent(
    `Permanently delete Synthetic account (${identity})?`,
  );
});
it("says that an installed extension keeps the account from being deleted", async () => {
  goodList();
  mocks.remove.mockResolvedValue({
    status: 409,
    data: { code: "EXTENSION_BLOCKS_ACCOUNT_DELETION" },
    error: { code: "EXTENSION_BLOCKS_ACCOUNT_DELETION", status: 409 },
  });
  mount(<UserList />);
  await screen.findByText(subject.email);
  fireEvent.click(screen.getByLabelText("User actions"));
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "An installed extension keeps this account from being deleted. See “Needs Attention” on the overview.",
  );
  expect(screen.getByText(subject.email)).toBeInTheDocument();
});
it.each(["Revoke", "Revoke all sessions"])(
  "retains confirmed sessions after rejected %s",
  async (label) => {
    goodList();
    mocks.sessions.mockResolvedValue({
      data: {
        sessions: [
          {
            id: "session-a",
            token: "synthetic-token",
            ipAddress: "192.0.2.1",
            createdAt: subject.createdAt,
            expiresAt: "2030-01-01T00:00:00Z",
          },
        ],
      },
      error: null,
    });
    mount(<UserDetail userId={subject.id} />);
    await screen.findByText(subject.email);
    fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));
    await screen.findByText("192.0.2.1");
    fireEvent.click(screen.getByRole("button", { name: label }));
    await screen.findByText("You do not have permission to perform this account action.");
    expect(screen.getByText("192.0.2.1")).toBeVisible();
  },
);
it("shows failed sessions as unavailable instead of empty", async () => {
  goodList();
  mount(<UserDetail userId={subject.id} />);
  await screen.findByText(subject.email);
  fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));
  await screen.findByText("Could not load sessions.");
  expect(screen.queryByText("No active sessions")).not.toBeInTheDocument();
});
const CHALLENGE = "11111111-1111-4111-8111-111111111111";
/** The state the browser holds when the administrator returns from the new sign-in. */
function returnFromSignIn() {
  sessionStorage.setItem(
    adminReauthStorageKey("http://admin-a.test"),
    JSON.stringify({
      phase: "completed",
      requests: [{ purpose: "user.role.change", targetId: subject.id }],
      challengeIds: [CHALLENGE],
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      returnPath: "/admin/users",
    }),
  );
}
function chooseRole(name: "Admin" | "User") {
  fireEvent.mouseDown(screen.getByRole("combobox", { name: "Role" }));
  fireEvent.click(screen.getByRole("option", { name }));
}
it.each(["list", "detail"])(
  "asks for a new sign-in before changing a role from %s",
  async (view) => {
    goodList();
    mount(view === "list" ? <UserList /> : <UserDetail userId={subject.id} />);
    await screen.findByText(subject.email);
    chooseRole("Admin");
    if (view === "detail") fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(
      await screen.findByText("Make Synthetic account (subject@example.test) an administrator"),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Prepare sign-in" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mocks.role).not.toHaveBeenCalled();
  },
);
it.each(["list", "detail"])(
  "changes the role from %s with the confirmed sign-in and the expected role",
  async (view) => {
    goodList();
    returnFromSignIn();
    mount(view === "list" ? <UserList /> : <UserDetail userId={subject.id} />);
    await screen.findByText(subject.email);
    chooseRole("Admin");
    if (view === "detail") fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue with verified sign-in" }));
    await waitFor(() => expect(mocks.role).toHaveBeenCalledTimes(1));
    expect(mocks.role).toHaveBeenCalledWith(
      subject.id,
      { role: "admin", expectedRole: "user" },
      { "idempotency-key": expect.any(String), "x-openmapx-reauth-challenge": CHALLENGE },
      expect.objectContaining({ client: expect.any(Object) }),
    );
    expect(mocks.update).not.toHaveBeenCalled();
    if (view === "list")
      await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.any(String), "error"));
    else await screen.findByText("You do not have permission to perform this account action.");
  },
);
it("saves a new name before asking to confirm a role change", async () => {
  goodList();
  mocks.update.mockResolvedValue({ data: { ...subject, name: "Renamed" }, error: null });
  mount(<UserDetail userId={subject.id} />);
  await screen.findByText(subject.email);
  fireEvent.change(screen.getByLabelText("Full name"), { target: { value: "Renamed" } });
  chooseRole("Admin");
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByRole("button", { name: "Prepare sign-in" });
  expect(mocks.update).toHaveBeenCalledTimes(1);
  expect(mocks.role).not.toHaveBeenCalled();
});
it("a closed and reopened create dialog keeps new inputs when the old request completes", async () => {
  let resolve!: (value: unknown) => void;
  mocks.create.mockReturnValue(
    new Promise((r) => {
      resolve = r;
    }),
  );
  const close = vi.fn();
  const cache = createTestQueryClient();
  caches.push(cache);
  const child = (open: boolean) => (
    <QueryClientProvider client={cache}>
      <CreateUserDialog open={open} onClose={close} />
    </QueryClientProvider>
  );
  const view = render(child(true));
  for (const [label, value] of [
    ["Full name", "First"],
    ["Email", "first@example.test"],
    ["Password", "synthetic-password"],
  ] as const)
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
  view.rerender(child(false));
  view.rerender(child(true));
  fireEvent.change(screen.getByLabelText("Full name"), { target: { value: "Second" } });
  await act(async () =>
    resolve({
      status: 200,
      data: {
        userId: subject.id,
        created: true,
        verificationDelivery: "queued",
        passwordSetupDelivery: "queued",
      },
    }),
  );
  expect(screen.getByLabelText("Full name")).toHaveValue("Second");
  expect(close).not.toHaveBeenCalled();
  expect(mocks.toast).not.toHaveBeenCalled();
});

it("removes administrator access through the same confirmed action", async () => {
  mocks.list.mockResolvedValue({
    data: { users: [{ ...subject, role: "admin" }], total: 2 },
    error: null,
  });
  returnFromSignIn();
  mount(<UserDetail userId={subject.id} />);
  await screen.findByText(subject.email);
  chooseRole("User");
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(
    await screen.findByText(
      "Remove administrator access from Synthetic account (subject@example.test)",
    ),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Continue with verified sign-in" }));
  await waitFor(() => expect(mocks.role).toHaveBeenCalledTimes(1));
  expect(mocks.role).toHaveBeenCalledWith(
    subject.id,
    { role: "user", expectedRole: "admin" },
    { "idempotency-key": expect.any(String), "x-openmapx-reauth-challenge": CHALLENGE },
    expect.objectContaining({ client: expect.any(Object) }),
  );
  expect(mocks.update).not.toHaveBeenCalled();
});

function DirtyControl() {
  const draft = useAdminDraft({
    id: "authority-test",
    baseline: { label: "saved" },
    editableKeys: ["label"],
    signature: "v1",
  });
  return (
    <button type="button" onClick={() => draft.setValues({ label: "draft" })}>
      Mark admin draft
    </button>
  );
}
it("requires Stay or Discard before issuing impersonation with a dirty administration draft", async () => {
  goodList();
  mount(
    <AdminDraftProvider>
      <DirtyControl />
      <UserList />
    </AdminDraftProvider>,
  );
  await screen.findByText(subject.email);
  fireEvent.click(screen.getByText("Mark admin draft"));
  fireEvent.click(screen.getByLabelText("User actions"));
  fireEvent.click(screen.getByRole("menuitem", { name: "Impersonate" }));
  await screen.findByText("Discard unsaved administration changes?");
  expect(mocks.impersonate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Stay" }));
  await waitFor(() =>
    expect(screen.queryByText("Discard unsaved administration changes?")).not.toBeInTheDocument(),
  );
  expect(mocks.impersonate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText("User actions"));
  fireEvent.click(screen.getByRole("menuitem", { name: "Impersonate" }));
  fireEvent.click(await screen.findByRole("button", { name: "Discard and continue" }));
  await waitFor(() => expect(mocks.impersonate).toHaveBeenCalledTimes(1));
});

it("completes impersonation redirect even when the originating row disappears mid-flight", async () => {
  let resolveImpersonate!: (result: { data: { user: { id: string } }; error: null }) => void;
  mocks.impersonate.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveImpersonate = resolve;
      }),
  );
  mocks.list.mockImplementation(async (params?: { query?: { searchValue?: string } }) => ({
    data: {
      users: params?.query?.searchValue ? [] : [subject],
      total: params?.query?.searchValue ? 0 : 1,
    },
    error: null,
  }));

  mount(<UserList />);
  await screen.findByText(subject.email);
  fireEvent.click(screen.getByLabelText("User actions"));
  fireEvent.click(screen.getByRole("menuitem", { name: "Impersonate" }));
  await waitFor(() => expect(mocks.impersonate).toHaveBeenCalledTimes(1));

  // Filter out the originating row while the impersonation request is still pending.
  fireEvent.change(screen.getByPlaceholderText(/Search users by email/i), {
    target: { value: "no-match" },
  });
  await screen.findByText("No users found");

  await act(async () => {
    resolveImpersonate({ data: { user: { id: subject.id } }, error: null });
    await Promise.resolve();
  });

  await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/"));
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
});

it("clears impersonation pending state and surfaces error when the originating row disappears before failure", async () => {
  let resolveImpersonate!: (result: {
    data: null;
    error: { code: string; message: string };
  }) => void;
  mocks.impersonate.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveImpersonate = resolve;
      }),
  );
  const secondUser = {
    ...subject,
    id: "subject-b",
    name: "Second account",
    email: "second@example.test",
  };
  mocks.list.mockImplementation(async (params?: { query?: { searchValue?: string } }) => ({
    data: {
      users: params?.query?.searchValue ? [secondUser] : [subject, secondUser],
      total: params?.query?.searchValue ? 1 : 2,
    },
    error: null,
  }));

  mount(<UserList />);
  await screen.findByText(subject.email);
  const [firstActionsButton] = screen.getAllByLabelText("User actions");
  expect(firstActionsButton).toBeDefined();
  if (firstActionsButton) fireEvent.click(firstActionsButton);
  fireEvent.click(screen.getByRole("menuitem", { name: "Impersonate" }));
  await waitFor(() => expect(mocks.impersonate).toHaveBeenCalledTimes(1));

  // Filter so only secondUser remains visible while subject-a's impersonation is pending.
  fireEvent.change(screen.getByPlaceholderText(/Search users by email/i), {
    target: { value: "second" },
  });
  await waitFor(() => expect(screen.queryByText(subject.email)).not.toBeInTheDocument());

  await act(async () => {
    resolveImpersonate({
      data: null,
      error: { code: "FORBIDDEN", message: "synthetic private error" },
    });
    await Promise.resolve();
  });

  expect(
    await screen.findByText("You do not have permission to perform this account action."),
  ).toBeVisible();
  expect(mocks.toast).not.toHaveBeenCalled();

  // Impersonating state must be reset so another user's menu item is enabled again.
  fireEvent.click(screen.getByLabelText("User actions"));
  expect(screen.getByRole("menuitem", { name: "Impersonate" })).not.toHaveAttribute(
    "aria-disabled",
    "true",
  );
});
