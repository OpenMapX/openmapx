"use client";

import type { ApiClient } from "@openmapx/core";
import { getAdminSystemStatus, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { PlatformConfiguration } from "@/components/admin/settings/PlatformConfiguration";
import { useActivityClient } from "../activity/activityQueries";

/** The admin system status the Updates page reads, cached once per API origin. */
export function systemStatusQueryOptions(client: ApiClient, apiUrl: string) {
  return queryOptions({
    queryKey: ["admin", "system", apiUrl],
    queryFn: async ({ signal }) =>
      unwrapAdminResponse(await getAdminSystemStatus({ client, signal })),
  });
}

/**
 * The release channel select of the Updates page. While an update is open the
 * page shows only that update's outcome, **Finish update** and **Return**, so
 * the select is hidden then.
 */
export function UpdatesReleaseChannel() {
  const { apiUrl, client } = useActivityClient();
  const { data } = useQuery(systemStatusQueryOptions(client, apiUrl));
  if (data?.update?.open) return null;
  return <PlatformConfiguration scope="release" />;
}
