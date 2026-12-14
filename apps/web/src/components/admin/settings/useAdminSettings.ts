"use client";

import { getAdminSettings, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import { useQuery } from "@tanstack/react-query";
import { useContext } from "react";
import { AdminDraftContext } from "@/lib/admin/AdminDraftProvider";
import { useActivityClient } from "../activity/activityQueries";

/** Read committed settings in the same access scope as the settings editor. */
export function useAdminSettings() {
  const { apiUrl, client } = useActivityClient();
  const draftStore = useContext(AdminDraftContext);
  const accessChanged = draftStore?.scopeKey === null;
  const query = useQuery({
    queryKey: ["admin", "settings", apiUrl, draftStore?.scopeKey ?? "isolated"],
    enabled: !accessChanged,
    queryFn: async ({ signal }) => unwrapAdminResponse(await getAdminSettings({ client, signal })),
  });
  return { query, accessChanged };
}
