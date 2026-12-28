import { create } from "zustand";

interface AuthPromptState {
  open: boolean;
  /** Why the person has to sign in, shown above the form. */
  notice?: string;
  show: (notice?: string) => void;
  close: () => void;
}

/**
 * Opens the sign-in dialog from outside the signed-in tree. The state lives in
 * a store because that tree remounts when the session changes, which would
 * otherwise close a dialog opened just before the session refresh lands.
 */
export const useAuthPromptStore = create<AuthPromptState>((set) => ({
  open: false,
  show: (notice) => set({ open: true, notice }),
  close: () => set({ open: false }),
}));
