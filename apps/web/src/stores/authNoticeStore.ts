import { create } from "zustand";

/** A sign-in, connection or sign-out that ended without its result, told once the page is back. */
export type AuthNotice =
  | { kind: "confirmation-expired"; returnUrl: string }
  | {
      kind: "provider-refused";
      step: "sign-in" | "connect";
      provider: string;
      reason: "cancelled" | "taken" | "failed";
    }
  | { kind: "provider-expired" }
  | { kind: "sign-out-failed" };

interface AuthNoticeState {
  notice: AuthNotice | null;
  show: (notice: AuthNotice) => void;
  clear: () => void;
  /** Takes back that signing out failed, and leaves every other notice alone. */
  clearSignOutFailed: () => void;
}

export const useAuthNoticeStore = create<AuthNoticeState>((set) => ({
  notice: null,
  show: (notice) => set({ notice }),
  clear: () => set({ notice: null }),
  clearSignOutFailed: () =>
    set((state) => (state.notice?.kind === "sign-out-failed" ? { notice: null } : state)),
}));
