import { beforeEach, describe, expect, it, vi } from "vitest";
import { providerErrorUrl } from "@/lib/authReturn";
import { useAuthNoticeStore } from "@/stores/authNoticeStore";
import { render, screen, userEvent } from "@/test";
import { AuthNotice } from "./AuthNotice";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const sendVerificationEmail = vi.hoisted(() => vi.fn());
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  authClient: { sendVerificationEmail },
}));

const PAGE = "/?place=osm%3Anode%3A12";

/** The address better-auth sends the browser to: ours with its error added. */
function comeBack(url: string, error: string) {
  const { pathname, search } = new URL(url, window.location.origin);
  const separator = search ? "&" : "?";
  window.history.replaceState(null, "", `${pathname}${search}${separator}error=${error}`);
}

const address = () => `${window.location.pathname}${window.location.search}`;

beforeEach(() => {
  vi.resetAllMocks();
  useAuthNoticeStore.getState().clear();
  window.history.replaceState(null, "", PAGE);
});

describe("AuthNotice after a provider", () => {
  it.each([
    ["sign-in", "access_denied", "Signing in with OpenStreetMap was cancelled."],
    ["connect", "access_denied", "Connecting your OpenStreetMap account was cancelled."],
    ["sign-in", "unable_to_get_user_info", "OpenStreetMap sign-in failed"],
    ["connect", "unable_to_get_user_info", "Failed to link OpenStreetMap account"],
    [
      "sign-in",
      "state_mismatch",
      "This sign-in has expired or was already used. Please try again.",
    ],
    [
      "connect",
      "account_already_linked_to_different_user",
      "This OpenStreetMap account is already connected to another OpenMapX account.",
    ],
  ] as const)("says on the same page that %s ended with %s", async (step, error, text) => {
    comeBack(providerErrorUrl(step, "openstreetmap"), error);
    render(<AuthNotice />);

    expect(screen.getByRole("alert")).toHaveTextContent(text);
    expect(address()).toBe(PAGE);

    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["state_mismatch", "state_not_found"])(
    "asks for another try when %s leaves the page unknown",
    (error) => {
      comeBack("/", error);
      render(<AuthNotice />);

      expect(screen.getByRole("alert")).toHaveTextContent("Please try again.");
      expect(address()).toBe("/");
    },
  );

  it("keeps a saved or shared place out of the address the server stores", () => {
    window.history.replaceState(null, "", `${PAGE}#sharedPlace=example`);

    expect(providerErrorUrl("sign-in", "openstreetmap")).toBe(
      `${window.location.origin}${PAGE}&auth-step=sign-in%3Aopenstreetmap`,
    );
  });

  it("names the page of the next attempt without the last one's error", () => {
    comeBack(providerErrorUrl("connect", "mapillary"), "access_denied");

    expect(providerErrorUrl("sign-in", "openstreetmap")).toBe(
      `${window.location.origin}${PAGE}&auth-step=sign-in%3Aopenstreetmap`,
    );
  });

  it("leaves an error it does not know in the address", () => {
    window.history.replaceState(null, "", "/?error=something&place=1");
    render(<AuthNotice />);

    expect(screen.queryByRole("alert")).toBeNull();
    expect(address()).toBe("/?error=something&place=1");
  });
});

describe("AuthNotice after a confirmation link", () => {
  it.each(["TOKEN_EXPIRED", "INVALID_TOKEN"])("offers a new message for %s", async (error) => {
    sendVerificationEmail.mockResolvedValue({ data: { status: true }, error: null });
    comeBack(PAGE, error);
    window.location.hash = "savedRow=example";
    render(<AuthNotice />);

    expect(address()).toBe(PAGE);
    expect(window.location.hash).toBe("#savedRow=example");
    await userEvent.click(screen.getByRole("button", { name: "Send a new message" }));
    await userEvent.type(screen.getByRole("textbox", { name: /Email/ }), "ada@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Send a new message" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Its link is valid for one hour.");
    expect(sendVerificationEmail).toHaveBeenCalledWith({
      email: "ada@example.com",
      callbackURL: `${window.location.origin}${PAGE}`,
    });
  });
});
