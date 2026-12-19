"use client";

import { getAdminSettings, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import { useQuery } from "@tanstack/react-query";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { useAdminDraftAuthority } from "@/lib/admin/adminDraftContext";

/** Read committed settings in the same access scope as the settings editor. */
export function useAdminSettings() {
  const { apiUrl, client } = useActivityClient();
  const { scopeKey = "isolated" } = useAdminDraftAuthority();
  const accessChanged = scopeKey === null;
  const query = useQuery({
    queryKey: ["admin", "settings", apiUrl, scopeKey],
    enabled: !accessChanged,
    queryFn: async ({ signal }) => unwrapAdminResponse(await getAdminSettings({ client, signal })),
  });
  return { query, accessChanged };
}
