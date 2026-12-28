import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, userEvent, waitFor, within } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/runtime/useFullScreenOnMobile", () => ({
  mobileFullScreenDialogPaperSx: {},
  useFullScreenOnMobile: () => true,
}));

const signInEmail = vi.fn();
const signUpEmail = vi.fn();
let signInProviders: string[] = [];
let session: { user: { id: string } } | null = null;
const signInSocial = vi.fn();
vi.mock("@openmapx/core", () => ({
  authClient: {
    signIn: {
      email: signInEmail,
      passkey: vi.fn(),
      social: signInSocial,
    },
    signUp: { email: signUpEmail },
    twoFactor: { verifyBackupCode: vi.fn(), verifyTotp: vi.fn() },
    emailOtp: { requestPasswordReset: vi.fn(), resetPassword: vi.fn() },
  },
  oauthProviders: [{ providerId: "openstreetmap", name: "OpenStreetMap", icon: "/osm.svg" }],
  useCapabilities: () => ({ signInProviders }),
  useSession: () => ({ data: session }),
}));

// The installed app routes OAuth to the system browser; an ordinary browser
// keeps it in the page. Tests choose per case.
const systemAuth = {
  route: "in-page" as "in-page" | "system-browser",
  runSystemAuth: vi.fn(),
};
vi.mock("@/lib/mobile/useSystemAuth", () => ({
  useSystemAuth: () => ({
    routeFor: () => systemAuth.route,
    thirdPartyPrimarySignIn: true,
    runSystemAuth: systemAuth.runSystemAuth,
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  systemAuth.route = "in-page";
  signInProviders = ["openstreetmap"];
  session = null;
  signInEmail.mockResolvedValue({ data: {}, error: null });
  signUpEmail.mockResolvedValue({ data: { token: null }, error: null });
});

describe("AuthDialog providers", () => {
  it("offers no provider this server has no client for", async () => {
    signInProviders = ["mapillary"];
    const { AuthDialog } = await import("./AuthDialog");
    render(<AuthDialog open onClose={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "auth.continueWith" })).toBeNull();
    expect(screen.queryByText("auth.oauthDirectDisclosure")).toBeNull();
    expect(screen.getByRole("button", { name: "auth.signInWithPasskey" })).toBeInTheDocument();
  });
});

describe("AuthDialog sign-up", () => {
  it("leads to the sign-in with the entries kept, without trying it unasked", async () => {
    signInProviders = [];
    const { AuthDialog } = await import("./AuthDialog");
    const onAuthenticated = vi.fn();
    render(<AuthDialog open onClose={vi.fn()} onAuthenticated={onAuthenticated} />);
    await userEvent.click(screen.getByRole("button", { name: "auth.createAccount" }));
    expect(screen.queryByText("common.or")).toBeNull();
    await userEvent.type(screen.getByRole("textbox", { name: /auth\.name/ }), "Ada");
    await userEvent.type(screen.getByRole("textbox", { name: /auth\.email/ }), "ada@example.com");
    await userEvent.type(screen.getByLabelText(/auth\.password/), "fixture-password");
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "auth.createAccount" }));

    await screen.findByText("auth.signUpDone");
    expect(signInEmail).not.toHaveBeenCalled();
    expect(onAuthenticated).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "auth.signIn" }));
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));
    expect(signInEmail).toHaveBeenCalledWith({
      email: "ada@example.com",
      password: "fixture-password",
    });
  });
});

it("is named after what it asks for", async () => {
  const { AuthDialog } = await import("./AuthDialog");
  render(<AuthDialog open onClose={vi.fn()} />);

  expect(screen.getByRole("dialog", { name: "auth.signIn" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "auth.createAccount" }));
  expect(screen.getByRole("dialog", { name: "auth.createAccount" })).toBeInTheDocument();
});

describe("AuthDialog in the installed app", () => {
  it("is usable again after a cancelled system-browser sign-in", async () => {
    systemAuth.route = "system-browser";
    systemAuth.runSystemAuth.mockResolvedValue("cancelled");
    const { AuthDialog } = await import("./AuthDialog");
    render(<AuthDialog open onClose={vi.fn()} />);

    await userEvent.click(screen.getByRole("button", { name: "auth.continueWith" }));

    await screen.findByText("mobileAuth.systemAuthCancelled");
    expect(
      (screen.getByRole("button", { name: "auth.continueWith" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(
      (screen.getByRole("button", { name: "auth.signIn" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(signInSocial).not.toHaveBeenCalled();
  });

  it("explains an unsupported device and stops offering a sign-in that cannot work", async () => {
    systemAuth.route = "system-browser";
    systemAuth.runSystemAuth.mockResolvedValue("unsupported");
    const { AuthDialog } = await import("./AuthDialog");
    render(<AuthDialog open onClose={vi.fn()} />);

    await userEvent.click(screen.getByRole("button", { name: "auth.signInWithPasskey" }));

    await screen.findByText("mobileAuth.systemAuthUnsupported");
    expect(screen.queryByText("mobileAuth.systemAuthFailed")).toBeNull();
    for (const name of ["auth.signInWithPasskey", "auth.continueWith"])
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    // Email and password still work in the page.
    expect(
      (screen.getByRole("button", { name: "auth.signIn" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(systemAuth.runSystemAuth).toHaveBeenCalledTimes(1);
  });

  it("keeps passkey and provider sign-in on after a bridge failure", async () => {
    systemAuth.route = "system-browser";
    systemAuth.runSystemAuth.mockResolvedValue("failed");
    const { AuthDialog } = await import("./AuthDialog");
    render(<AuthDialog open onClose={vi.fn()} />);

    await userEvent.click(screen.getByRole("button", { name: "auth.signInWithPasskey" }));

    await screen.findByText("mobileAuth.systemAuthFailed");
    expect(screen.queryByText("mobileAuth.systemAuthUnsupported")).toBeNull();
    for (const name of ["auth.signInWithPasskey", "auth.continueWith"])
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("reports a completed system-browser sign-in as authenticated", async () => {
    systemAuth.route = "system-browser";
    systemAuth.runSystemAuth.mockResolvedValue("ok");
    const { AuthDialog } = await import("./AuthDialog");
    const onAuthenticated = vi.fn();
    render(<AuthDialog open onClose={vi.fn()} onAuthenticated={onAuthenticated} />);

    await userEvent.click(screen.getByRole("button", { name: "auth.continueWith" }));

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));
  });
});

describe("AuthDialog notice", () => {
  it("renders the notice when provided", async () => {
    const { AuthDialog } = await import("./AuthDialog");
    const { unmount } = render(
      <AuthDialog open onClose={vi.fn()} notice="Sign in again to confirm" />,
    );
    expect(screen.getByText("Sign in again to confirm")).not.toBeNull();
    unmount();

    render(<AuthDialog open onClose={vi.fn()} />);
    expect(screen.queryByText("Sign in again to confirm")).toBeNull();
  });
});

describe("AuthDialog dismissal policy", () => {
  it("passes the hosting contribution return path to social sign-in", async () => {
    const { AuthDialog } = await import("./AuthDialog");
    const callbackPath = "/?place=osm%3Anode%3A12&placeLocation=13.4%2C52.5&osmContribution=1";
    render(<AuthDialog open onClose={vi.fn()} callbackPath={callbackPath} />);
    await userEvent.click(screen.getByRole("button", { name: "auth.continueWith" }));
    expect(signInSocial).toHaveBeenCalledWith({
      provider: "openstreetmap",
      callbackURL: new URL(callbackPath, window.location.origin).href,
    });
  });

  it("dismisses without reporting successful authentication", async () => {
    const { AuthDialog } = await import("./AuthDialog");
    const onClose = vi.fn();
    const onAuthenticated = vi.fn();
    render(<AuthDialog open onClose={onClose} onAuthenticated={onAuthenticated} />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onAuthenticated).not.toHaveBeenCalled();
  });

  it("distinguishes successful authentication from dismissal", async () => {
    const { AuthDialog } = await import("./AuthDialog");
    const onClose = vi.fn();
    const onAuthenticated = vi.fn();
    render(<AuthDialog open onClose={onClose} onAuthenticated={onAuthenticated} />);
    await userEvent.type(screen.getByRole("textbox", { name: /auth\.email/ }), "ada@example.com");
    await userEvent.type(screen.getByLabelText(/auth\.password/), "fixture-password");
    await userEvent.click(screen.getByRole("button", { name: "auth.signIn" }));
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    [true, 1],
    [false, 0],
  ])(
    "closes once the first session lookup names an account, if dismissible: %s",
    async (dismissible, closed) => {
      const { AuthDialog } = await import("./AuthDialog");
      const onClose = vi.fn();
      const dialog = () => <AuthDialog open onClose={onClose} dismissible={dismissible} />;
      const view = render(dialog());
      expect(onClose).not.toHaveBeenCalled();
      session = { user: { id: "user-a" } };
      view.rerender(dialog());
      view.rerender(dialog());
      expect(onClose).toHaveBeenCalledTimes(closed);
    },
  );

  it("stays open for someone who has to sign in again", async () => {
    session = { user: { id: "user-a" } };
    const { AuthDialog } = await import("./AuthDialog");
    const onClose = vi.fn();
    render(<AuthDialog open onClose={onClose} />);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("cannot be dismissed by Escape, backdrop or a close action when disabled", async () => {
    const { AuthDialog } = await import("./AuthDialog");
    const onClose = vi.fn();
    render(<AuthDialog open onClose={onClose} dismissible={false} />);

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    const backdrop = document.querySelector(".MuiBackdrop-root");
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop as Element);
    fireEvent.click(backdrop as Element);

    expect(screen.queryByRole("button", { name: "common.close" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps the sign-in button's name while it waits for the answer", async () => {
    const answer = Promise.withResolvers<{ data: object; error: null }>();
    signInEmail.mockReturnValueOnce(answer.promise);
    const { AuthDialog } = await import("./AuthDialog");
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<AuthDialog open onClose={onClose} />);

    await user.type(screen.getByRole("textbox", { name: /auth\.email/ }), "ada@example.com");
    await user.type(screen.getByLabelText(/auth\.password/), "fixture-password");
    await user.click(screen.getByRole("button", { name: "auth.signIn" }));

    const button = await screen.findByRole("button", { name: /auth\.signIn$/ });
    expect(button).toBeDisabled();
    expect(within(button).getByRole("progressbar")).toBeInTheDocument();
    answer.resolve({ data: {}, error: null });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("keeps successful email sign-in behavior unchanged", async () => {
    const { AuthDialog } = await import("./AuthDialog");
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<AuthDialog open onClose={onClose} />);

    await user.type(screen.getByRole("textbox", { name: /auth\.email/ }), "ada@example.com");
    await user.type(screen.getByLabelText(/auth\.password/), "fixture-password");
    await user.click(screen.getByRole("button", { name: "auth.signIn" }));

    await waitFor(() => {
      expect(signInEmail).toHaveBeenCalledWith({
        email: "ada@example.com",
        password: "fixture-password",
      });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
