"use client";

import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import { useSavedLists, useSavedPlacesStore, useSession } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { ReceivedListDetail } from "./ReceivedListDetail";
import { SavedLabeledTab } from "./SavedLabeledTab";
import { SavedListDetail } from "./SavedListDetail";
import { SavedListsTab } from "./SavedListsTab";
import { SavedTripsTab } from "./SavedTripsTab";
import { useCloseSavedWhenSignedOut } from "./useCloseSavedWhenSignedOut";

export function SavedPlacesContent() {
  const t = useTranslations("saved");
  const activeTab = useSavedPlacesStore((s) => s.activeTab);
  const setActiveTab = useSavedPlacesStore((s) => s.setActiveTab);
  const selectedListId = useSavedPlacesStore((s) => s.selectedListId);
  const { data: session, isPending } = useSession();
  const { data: ownLists } = useSavedLists();

  useCloseSavedWhenSignedOut(isPending, session?.user?.id);
  if (!isPending && !session?.user?.id) return null;

  if (selectedListId !== null) {
    return ownLists && !ownLists.some((list) => list.id === selectedListId) ? (
      <ReceivedListDetail listId={selectedListId} />
    ) : (
      <SavedListDetail />
    );
  }

  return (
    <>
      <Tabs
        value={activeTab}
        onChange={(_, v: typeof activeTab) => setActiveTab(v)}
        sx={{
          "& .MuiTabs-list": { justifyContent: "space-evenly" },
          borderBottom: "1px solid var(--omx-border-light)",
        }}
      >
        <Tab value="lists" label={t("lists")} />
        <Tab value="labeled" label={t("labeled")} />
        <Tab value="trips" label={t("trips")} />
      </Tabs>

      {activeTab === "lists" && <SavedListsTab />}
      {activeTab === "labeled" && <SavedLabeledTab />}
      {activeTab === "trips" && session?.user?.id && <SavedTripsTab key={session.user.id} />}
    </>
  );
}
