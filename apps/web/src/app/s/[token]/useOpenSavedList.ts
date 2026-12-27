import { PANEL, useSavedPlacesStore, useSidebarStore } from "@openmapx/core";
import { useRouter } from "next/navigation";

/** Leaves the share page and opens one of the reader's lists in the app. */
export function useOpenSavedList(): (listId: string) => void {
  const router = useRouter();
  return (listId) => {
    useSavedPlacesStore.getState().setActiveTab("lists");
    useSavedPlacesStore.getState().selectList(listId);
    useSidebarStore.getState().openSidebar(PANEL.SAVED);
    router.push("/");
  };
}
