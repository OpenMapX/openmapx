"use client";

import { useQuery } from "@tanstack/react-query";
import { useActivityClient } from "@/components/admin/activity/activityQueries";
import { serviceAdminQueries } from "@/lib/admin/serviceAdmin";

/** How often a page that watches the services re-reads the list while it is visible. */
export const SERVICES_LIST_POLL_MS = 30_000;

/**
 * The service list. With `poll`, it is read again every 30 seconds; the query
 * pauses while the browser tab is hidden and catches up when it is shown.
 */
export function useServicesList({ poll = false }: { poll?: boolean } = {}) {
  const { client, apiUrl } = useActivityClient();
  return useQuery({
    ...serviceAdminQueries(client, apiUrl).list(),
    refetchInterval: poll ? SERVICES_LIST_POLL_MS : false,
  });
}
export function useServiceDetail(id: string) {
  const { client, apiUrl } = useActivityClient();
  return useQuery({ ...serviceAdminQueries(client, apiUrl).detail(id), enabled: Boolean(id) });
}
export function useServiceConfig(id: string) {
  const { client, apiUrl } = useActivityClient();
  return useQuery({ ...serviceAdminQueries(client, apiUrl).config(id), enabled: Boolean(id) });
}
export function useServiceCredentials(id: string) {
  const { client, apiUrl } = useActivityClient();
  return useQuery({ ...serviceAdminQueries(client, apiUrl).credentials(id), enabled: Boolean(id) });
}
export function useServiceSelection() {
  const { client, apiUrl } = useActivityClient();
  return useQuery(serviceAdminQueries(client, apiUrl).selection());
}
