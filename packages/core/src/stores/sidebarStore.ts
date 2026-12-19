import { create } from "zustand";
import { coreLog } from "../diagnostics/coreLog";
import { PANEL } from "../panels/ids";
import { getPanel } from "../panels/registry";

interface SidebarState {
  activeSidebarId: string | null;
  activeDetailId: string | null;
  collapsed: boolean;
  openSidebar: (id: string) => void;
  closeSidebar: () => void;
  openDetail: (id: string) => void;
  closeDetail: () => void;
  closeAll: () => void;
  setCollapsed: (collapsed: boolean) => void;
  toggleCollapsed: () => void;
}

export const useSidebarStore = create<SidebarState>((set, get) => ({
  activeSidebarId: null,
  activeDetailId: null,
  collapsed: false,

  openSidebar: (id) => {
    const current = get().activeSidebarId;
    if (current && current !== id) {
      try {
        getPanel(current)?.onDeactivate?.();
      } catch (e) {
        coreLog.error(`[sidebar] onDeactivate failed for panel "${current}":`, e);
      }
    }
    set({
      activeSidebarId: id,
      collapsed: false,
      ...(id === PANEL.PLACE ? { activeDetailId: null } : {}),
    });
  },

  closeSidebar: () => {
    const current = get().activeSidebarId;
    if (current) {
      try {
        getPanel(current)?.onDeactivate?.();
      } catch (e) {
        coreLog.error(`[sidebar] onDeactivate failed for panel "${current}":`, e);
      }
    }
    set({ activeSidebarId: null, activeDetailId: null, collapsed: false });
  },

  openDetail: (id) => {
    const { activeSidebarId, collapsed } = get();
    if (
      id === PANEL.PLACE_CARD &&
      (!activeSidebarId || activeSidebarId === PANEL.PLACE || collapsed)
    ) {
      get().openSidebar(PANEL.PLACE);
      return;
    }
    set({ activeDetailId: id });
  },
  closeDetail: () => set({ activeDetailId: null }),

  closeAll: () => {
    const current = get().activeSidebarId;
    if (current) {
      try {
        getPanel(current)?.onDeactivate?.();
      } catch (e) {
        coreLog.error(`[sidebar] onDeactivate failed for panel "${current}":`, e);
      }
    }
    set({ activeSidebarId: null, activeDetailId: null, collapsed: false });
  },

  setCollapsed: (collapsed) => set({ collapsed }),
  toggleCollapsed: () => set((s) => ({ collapsed: !s.collapsed })),
}));
