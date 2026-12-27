import type { OsmContributionCapabilities } from "@openmapx/core";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthRoute } from "@/lib/mobile/useSystemAuth";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const link = vi.fn();
vi.mock("@openmapx/core", async () => {
  const actual = await vi.importActual<typeof import("@openmapx/core")>("@openmapx/core");
  return { ...actual, authClient: { linkSocial: (input: unknown) => link(input) } };
});

const systemAuth = { route: "in-page" as AuthRoute, runSystemAuth: vi.fn() };
vi.mock("@/lib/mobile/useSystemAuth", () => ({
  useSystemAuth: () => ({
    routeFor: () => systemAuth.route,
    runSystemAuth: systemAuth.runSystemAuth,
  }),
}));

const { callbackUrlFor, linkScopesFor, OsmContributionGate } = await import(
  "./OsmContributionGate"
);

const BASE: OsmContributionCapabilities = {
  enabled: true,
  directEditingEnabled: true,
  linked: true,
  canWriteApi: true,
  canWriteNotes: true,
  contributorTermsAgreed: true,
  activeBlock: false,
  requiredScopes: [],
  actions: { reauthorize: false },
};

function renderGate(
  capabilities: OsmContributionCapabilities | undefined,
  overrides: Partial<Parameters<typeof OsmContributionGate>[0]> = {},
) {
  return render(
    <OsmContributionGate
      intent="edit"
      capabilities={capabilities}
      isLoading={false}
      isError={false}
      hasUnsentInput={false}
      onRetry={async () => ({ data: capabilities, isError: false })}
      {...overrides}
    />,
  );
}

beforeEach(() => {
  link.mockReset();
  link.mockResolvedValue({ data: null, error: null });
  systemAuth.route = "in-page";
  systemAuth.runSystemAuth.mockReset();
});

describe("linkScopesFor", () => {
  const none = { canWriteApi: false, canWriteNotes: false };

  it("always carries base identity plus the intended action", () => {
    expect(linkScopesFor("edit", none)).toEqual(["openid", "read_prefs", "write_api"]);
    expect(linkScopesFor("note", none)).toEqual(["openid", "read_prefs", "write_notes"]);
  });

  it("keeps what the account already allows", () => {
    const both = ["openid", "read_prefs", "write_api", "write_notes"];
    expect(linkScopesFor("edit", { ...none, canWriteNotes: true })).toEqual(both);
    expect(linkScopesFor("note", { ...none, canWriteApi: true })).toEqual(both);
  });
});

describe("callbackUrlFor", () => {
  it("adds only a boolean marker to the same-origin URL", () => {
    const url = new URL(
      callbackUrlFor("https://maps.example/place/node%2F12?tab=overview#savedRow=example"),
    );
    expect(url.hash).toBe("");
    expect(url.origin).toBe("https://maps.example");
    expect(url.searchParams.get("osmContribution")).toBe("1");
    expect(url.searchParams.get("tab")).toBe("overview");
    expect([...url.searchParams.keys()].sort()).toEqual(["osmContribution", "tab"]);
  });
});

describe("gate states", () => {
  it("shows a loading state", () => {
    renderGate(BASE, { isLoading: true });
    expect(screen.getByText("osmContributions.loading")).not.toBeNull();
  });

  it("shows an unavailable state on error", () => {
    renderGate(undefined, { isError: true });
    expect(screen.getByText("osmContributions.gateUnavailableTitle")).not.toBeNull();
  });

  it("asks to link an account", async () => {
    renderGate({ ...BASE, linked: false, canWriteApi: false, canWriteNotes: false });
    await userEvent.click(screen.getByText("osmContributions.gateLinkAction"));
    expect(link).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openstreetmap",
        scopes: ["openid", "read_prefs", "write_api"],
      }),
    );
  });

  it("asks for a new sign-in when the first link is refused for an old sign-in", async () => {
    window.history.replaceState({}, "", "/place/node%2F12?tab=overview");
    link.mockResolvedValue({
      data: null,
      error: { code: "FRESH_SIGN_IN_REQUIRED", status: 401, statusText: "Unauthorized" },
    });
    renderGate({ ...BASE, linked: false, canWriteApi: false, canWriteNotes: false });
    await userEvent.click(screen.getByText("osmContributions.gateLinkAction"));

    const signIn = await screen.findByText("account.freshSignIn.signInAgain");
    expect(screen.getByText("account.freshSignIn.notice")).not.toBeNull();
    expect(signIn.closest("a")?.getAttribute("href")).toBe(
      `/auth/confirm?return=${encodeURIComponent("/place/node%2F12?tab=overview")}`,
    );
    expect(link).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "is refused",
      async () => ({ data: null, error: { code: "PROVIDER_NOT_FOUND", status: 404 } }),
    ],
    ["gets no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("says that a connection did not start when it %s", async (_label, answer) => {
    link.mockImplementation(answer);
    renderGate({ ...BASE, linked: false, canWriteApi: false, canWriteNotes: false });
    await userEvent.click(screen.getByText("osmContributions.gateLinkAction"));
    expect(await screen.findByText("account.failedLink")).not.toBeNull();
  });

  it("reopens the editor only after the account was connected, not over the notice of a refusal", async () => {
    renderGate({ ...BASE, linked: false, canWriteApi: false, canWriteNotes: false });
    await userEvent.click(screen.getByText("osmContributions.gateLinkAction"));

    const { callbackURL, errorCallbackURL } = link.mock.calls[0]?.[0] as Record<string, string>;
    expect(new URL(callbackURL ?? "").searchParams.has("osmContribution")).toBe(true);
    expect(new URL(errorCallbackURL ?? "").searchParams.has("osmContribution")).toBe(false);
  });

  it("asks for the missing action scope and keeps the other one", async () => {
    renderGate({ ...BASE, canWriteApi: false });
    await userEvent.click(screen.getByText("osmContributions.gateScopeAction"));
    expect(link).toHaveBeenCalledWith(
      expect.objectContaining({
        scopes: ["openid", "read_prefs", "write_api", "write_notes"],
      }),
    );
  });

  it("asks for what is missing by now, not for what was missing when it opened", async () => {
    const opened = { ...BASE, canWriteApi: false, canWriteNotes: false };
    const { unmount } = renderGate(opened, {
      onRetry: async () => ({ data: { ...BASE, canWriteApi: false }, isError: false }),
    });
    await userEvent.click(screen.getByText("osmContributions.gateScopeAction"));
    expect(link).toHaveBeenCalledWith(
      expect.objectContaining({
        scopes: ["openid", "read_prefs", "write_api", "write_notes"],
      }),
    );
    unmount();
    link.mockClear();

    renderGate(opened, { onRetry: async () => ({ data: BASE, isError: false }) });
    await userEvent.click(screen.getByText("osmContributions.gateScopeAction"));
    expect(link).not.toHaveBeenCalled();
  });

  it("asks for nothing while it cannot read what is allowed", async () => {
    const opened = { ...BASE, canWriteApi: false };
    renderGate(opened, { onRetry: async () => ({ data: opened, isError: true }) });
    await userEvent.click(screen.getByText("osmContributions.gateScopeAction"));
    expect(link).not.toHaveBeenCalled();
  });

  it.each([
    ["map edits", { directEditingEnabled: false }],
    ["contributions", { enabled: false, directEditingEnabled: false }],
  ])("asks for nothing once the operator has switched off %s", async (_label, switchedOff) => {
    const opened = { ...BASE, canWriteApi: false };
    const onRetry = vi.fn(async () => ({ data: { ...opened, ...switchedOff }, isError: false }));
    renderGate(opened, { onRetry });

    await userEvent.click(screen.getByText("osmContributions.gateScopeAction"));

    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(link).not.toHaveBeenCalled();
  });

  it("does not leave the page once the dialog is closed", async () => {
    const read = Promise.withResolvers<{ data: OsmContributionCapabilities; isError: boolean }>();
    const missing = { ...BASE, canWriteApi: false };
    const { unmount } = renderGate(missing, { onRetry: () => read.promise });
    await userEvent.click(screen.getByText("osmContributions.gateScopeAction"));

    unmount();
    read.resolve({ data: missing, isError: false });
    await read.promise;

    expect(link).not.toHaveBeenCalled();
  });

  it("surfaces the trusted contributor-terms and block links only", () => {
    const { unmount } = renderGate({
      ...BASE,
      contributorTermsAgreed: false,
      actions: {
        reauthorize: true,
        contributorTermsUrl: "https://www.openstreetmap.org/user/terms",
      },
    });
    expect(
      screen.getByText("osmContributions.gateTermsAction").closest("a")?.getAttribute("href"),
    ).toBe("https://www.openstreetmap.org/user/terms");
    unmount();

    renderGate({
      ...BASE,
      activeBlock: true,
      actions: {
        reauthorize: false,
        accountMessagesUrl: "https://www.openstreetmap.org/messages/inbox",
      },
    });
    expect(
      screen.getByText("osmContributions.gateBlockedAction").closest("a")?.getAttribute("href"),
    ).toBe("https://www.openstreetmap.org/messages/inbox");
  });

  it("offers re-authorization, not a dead end, when the token is unusable", () => {
    // `reauthorization_required` reports linked with the conservative defaults
    // and no action URL; the terms panel would have rendered no button at all.
    renderGate({
      ...BASE,
      canWriteApi: false,
      canWriteNotes: false,
      contributorTermsAgreed: false,
      requiredScopes: ["write_api", "write_notes"],
      actions: { reauthorize: true },
    });
    expect(screen.getByText("osmContributions.gateScopeAction")).not.toBeNull();
    expect(screen.queryByText("osmContributions.gateTermsTitle")).toBeNull();
  });

  it("says that contributions are switched off instead of asking for an account", () => {
    renderGate({ ...BASE, enabled: false, directEditingEnabled: false, linked: false });
    expect(screen.getByText("osmContributions.errorFeatureDisabled")).not.toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("explains the direct-editing kill switch without offering an edit", () => {
    renderGate({ ...BASE, directEditingEnabled: false });
    expect(screen.getByText("osmContributions.errorDirectEditingDisabled")).not.toBeNull();
  });

  it("warns before navigating away with unsent input", () => {
    renderGate({ ...BASE, canWriteApi: false }, { hasUnsentInput: true });
    expect(screen.getByText("osmContributions.gateDiscardWarning")).not.toBeNull();
  });

  it("renders nothing once every gate is satisfied", () => {
    const { container } = renderGate(BASE);
    expect(container.innerHTML).toBe("");
  });
});

describe("in the installed app", () => {
  beforeEach(() => {
    systemAuth.route = "system-browser";
    systemAuth.runSystemAuth.mockResolvedValue("ok");
  });

  it.each([
    ["note", { canWriteNotes: false }, "gateScopeAction"],
    ["edit", { canWriteApi: false }, "gateScopeAction"],
    ["note", { linked: false }, "gateLinkAction"],
    ["edit", { linked: false }, "gateLinkAction"],
  ] as const)(
    "opens the connected accounts in the system browser for %s and reads the account again (%o)",
    async (intent, missing, action) => {
      const onRetry = vi.fn(async () => ({ data: BASE, isError: false }));
      renderGate({ ...BASE, ...missing }, { intent, onRetry });

      await userEvent.click(screen.getByText(`osmContributions.${action}`));

      expect(systemAuth.runSystemAuth.mock.calls).toEqual([["link-provider"]]);
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(link).not.toHaveBeenCalled();
    },
  );

  it("reads the account only after the browser is done, and takes one request at a time", async () => {
    let finish: (outcome: string) => void = () => {};
    systemAuth.runSystemAuth.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const onRetry = vi.fn(async () => ({ data: BASE, isError: false }));
    renderGate({ ...BASE, canWriteApi: false }, { onRetry });
    const button = screen.getByRole("button", { name: "osmContributions.gateScopeAction" });

    await userEvent.click(button);
    expect(button).toBeDisabled();
    expect(onRetry).not.toHaveBeenCalled();

    finish("cancelled");
    await screen.findByText("mobileAuth.changeCancelled");
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(button).toBeEnabled();
  });

  it.each([
    ["ok", "osmContributions.gateStillMissing"],
    ["failed", "mobileAuth.changeFailed"],
    ["cancelled", "mobileAuth.changeCancelled"],
    ["unsupported", "mobileAuth.changeUnsupported"],
  ])("says so when the permission is still missing after the outcome %s", async (outcome, text) => {
    systemAuth.runSystemAuth.mockResolvedValue(outcome);
    renderGate({ ...BASE, canWriteApi: false });

    await userEvent.click(screen.getByText("osmContributions.gateScopeAction"));

    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it("does not try in an app that cannot come back from the browser", async () => {
    systemAuth.route = "external-browser-only";
    renderGate({ ...BASE, canWriteApi: false });

    await userEvent.click(screen.getByText("osmContributions.gateScopeAction"));

    expect(await screen.findByText("mobileAuth.changeNeedsUpdate")).toBeInTheDocument();
    expect(systemAuth.runSystemAuth).not.toHaveBeenCalled();
    expect(link).not.toHaveBeenCalled();
  });
});
