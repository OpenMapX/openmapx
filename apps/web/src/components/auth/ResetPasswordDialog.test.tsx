import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@/test";
import { ResetPasswordDialog } from "./ResetPasswordDialog";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const mocks = vi.hoisted(() => ({
  search: "",
  replace: vi.fn(),
  resetPassword: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}));

vi.mock("@openmapx/core", () => ({
  authClient: {
    resetPassword: mocks.resetPassword,
  },
}));

describe("ResetPasswordDialog", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.search = "";
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("keeps the form after a temporary failure and ends it for an invalid token", async () => {
    mocks.search = "token=retry";
    mocks.resetPassword
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ error: { code: "INVALID_TOKEN" } });
    render(<ResetPasswordDialog />);
    const input = screen.getByLabelText(/New password/i);
    fireEvent.change(input, { target: { value: "another-password" } });
    const submit = () => fireEvent.click(screen.getByRole("button", { name: /reset password/i }));
    await act(async () => {
      submit();
    });
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(input).toHaveValue("another-password");
    await act(async () => {
      submit();
    });
    expect(input).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /back to sign in/i })).toBeInTheDocument();
  });
  it("isolates state, async completions, and close timers across reset tokens", async () => {
    let resolveTokenA!: (result: { error: null }) => void;
    mocks.resetPassword.mockImplementationOnce(
      () =>
        new Promise<{ error: null }>((resolve) => {
          resolveTokenA = resolve;
        }),
    );

    mocks.search = "token=token-a";
    const view = render(<ResetPasswordDialog />);

    const inputA = screen.getByLabelText(/New Password/i);
    fireEvent.change(inputA, { target: { value: "secret-for-a" } });
    fireEvent.click(screen.getByRole("button", { name: /Reset Password/i }));
    expect(mocks.resetPassword).toHaveBeenCalledWith({
      newPassword: "secret-for-a",
      token: "token-a",
    });

    // Clear reset params and open a second token without unmounting.
    mocks.search = "";
    view.rerender(<ResetPasswordDialog />);
    mocks.search = "token=token-b";
    view.rerender(<ResetPasswordDialog />);

    // Token B must start clean with an empty password input.
    expect(screen.getByLabelText(/New Password/i)).toHaveValue("");

    // Late resolution from token A must not show success over token B or navigate away.
    await act(async () => {
      resolveTokenA({ error: null });
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("cancels a pending success close timer when a new token replaces the flow", async () => {
    mocks.resetPassword.mockResolvedValueOnce({ error: null });

    mocks.search = "token=token-a";
    const view = render(<ResetPasswordDialog />);

    fireEvent.change(screen.getByLabelText(/New Password/i), { target: { value: "pw-a" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Reset Password/i }));
      await Promise.resolve();
    });
    expect(screen.getByRole("alert")).toBeInTheDocument();

    // Switch directly to token B before token A's 2000ms redirect fires.
    mocks.search = "token=token-b";
    view.rerender(<ResetPasswordDialog />);

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/New Password/i)).toHaveValue("");
  });
});
