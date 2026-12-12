import { create } from "zustand";

export type AccountSettingsSection = "timeline" | "sharing" | "privacy" | null;

interface AccountSettingsState {
  cleanupIncomplete: boolean;
  setCleanupIncomplete: (incomplete: boolean) => void;
  open: boolean;
  section: AccountSettingsSection;
  show: (section?: AccountSettingsSection) => void;
  close: () => void;
}

export const useAccountSettingsStore = create<AccountSettingsState>((set) => ({
  cleanupIncomplete: false,
  setCleanupIncomplete: (cleanupIncomplete) => set({ cleanupIncomplete }),
  open: false,
  section: null,
  show: (section = null) => set({ open: true, section }),
  close: () => set({ open: false, section: null }),
}));
