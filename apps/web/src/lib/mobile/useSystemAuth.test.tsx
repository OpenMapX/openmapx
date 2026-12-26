import type { AuthPurpose } from "@openmapx/core/navigation";
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime: {
  state: string;
  browserAuthority: boolean;
  handshake: { platform: string } | null;
  client: { request: ReturnType<typeof vi.fn> } | null;
} = { state: "native-compatible", browserAuthority: false, handshake: null, client: null };

vi.mock("./MobileRuntimeProvider", () => ({ useMobileRuntimeContext: () => runtime }));
const verify = vi.fn();
const refreshSession = vi.fn();
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  apiUrl: (path: string) => `https://openmapx.test${path}`,
  authClient: { oneTimeToken: { verify } },
  refreshSession,
}));

const { ACCOUNT_CHANGE_CODE } = await import("./systemAuth");
const { useSystemAuth } = await import("./useSystemAuth");

const systemAuth = () => renderHook(() => useSystemAuth()).result.current;
const run = (purpose: AuthPurpose = "sign-in") => systemAuth().runSystemAuth(purpose);

beforeEach(() => {
  runtime.state = "native-compatible";
  runtime.browserAuthority = false;
  runtime.handshake = null;
  runtime.client = { request: vi.fn() };
  verify.mockReset().mockResolvedValue({ error: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useSystemAuth routes", () => {
  it("lets an iPhone connect a provider although it cannot sign in with one", () => {
    runtime.handshake = { platform: "ios" };

    expect(systemAuth().routeFor("oauth")).toBe("unavailable");
    expect(systemAuth().routeFor("link-provider")).toBe("system-browser");
    expect(systemAuth().routeFor("passkey")).toBe("system-browser");
  });

  it("keeps everything in the page of an ordinary browser", () => {
    runtime.browserAuthority = true;
    runtime.state = "browser";

    expect(systemAuth().routeFor("link-provider")).toBe("in-page");
    expect(systemAuth().routeFor("passkey")).toBe("in-page");
  });

  it("does not promise a way back from the browser to a shell of another version", () => {
    runtime.state = "native-incompatible";

    expect(systemAuth().routeFor("link-provider")).toBe("external-browser-only");
    expect(systemAuth().routeFor("passkey")).toBe("external-browser-only");
  });
});

describe("useSystemAuth redemption", () => {
  const exchange = vi.fn(async () => Response.json({ token: "one-time-token" }));
  const answerWith = (handoffCode: string) =>
    runtime.client?.request.mockResolvedValue({
      type: "auth.result",
      payload: {
        requestId: "auth",
        status: "ok",
        handoffCode,
        state: "s".repeat(22),
        codeVerifier: "v".repeat(43),
      },
    });

  beforeEach(() => {
    exchange.mockClear();
    refreshSession.mockClear();
    vi.stubGlobal("fetch", exchange);
  });

  it("signs the app in with the browser's session", async () => {
    answerWith("c".repeat(43));

    await expect(run("sign-in")).resolves.toBe("ok");

    expect(exchange).toHaveBeenCalledExactlyOnceWith(
      "https://openmapx.test/api/mobile-auth/exchange",
      expect.objectContaining({ method: "POST" }),
    );
    expect(verify).toHaveBeenCalledWith({ token: "one-time-token" });
    expect(refreshSession).toHaveBeenCalledOnce();
  });

  it.each<AuthPurpose>(["link-provider", "add-passkey"])(
    "reports %s as done and stays signed in to its own account",
    async (purpose) => {
      answerWith(ACCOUNT_CHANGE_CODE);

      await expect(run(purpose)).resolves.toBe("ok");

      expect(runtime.client?.request).toHaveBeenCalledWith(
        "auth.open",
        expect.objectContaining({ purpose }),
        expect.anything(),
      );
      expect(exchange).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();
    },
  );
});

describe("useSystemAuth outcomes", () => {
  it("reports unsupported only when the shell refuses this device", async () => {
    runtime.client?.request.mockResolvedValue({
      type: "auth.result",
      payload: { requestId: "auth-sign-in", status: "unsupported" },
    });

    await expect(run()).resolves.toBe("unsupported");
  });

  it.each([
    ["the request times out", new Error("timeout")],
    ["the channel resets", new Error("channel-reset")],
    ["there is no transport", new Error("no-transport")],
    ["too many requests are pending", new Error("too-many-pending")],
  ])("reports a bridge failure as failed when %s", async (_label, error) => {
    runtime.client?.request.mockRejectedValue(error);

    await expect(run()).resolves.toBe("failed");
  });

  it("reports failed when there is no compatible shell to ask", async () => {
    runtime.client = null;
    await expect(run()).resolves.toBe("failed");
    runtime.client = { request: vi.fn() };
    runtime.state = "browser";
    await expect(run()).resolves.toBe("failed");
  });
});
