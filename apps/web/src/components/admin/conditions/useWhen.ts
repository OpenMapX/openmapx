import { useCallback } from "react";
import { useAdminFormat } from "@/lib/admin/adminFormat";

/** An instant by how far away it is, with the date and time for whoever needs them. */
export function useWhen(): (value: string) => string {
  const { relative, timestamp } = useAdminFormat();
  return useCallback(
    (value) => {
      const away = relative(value);
      return away ? `${away} (${timestamp(value)})` : timestamp(value);
    },
    [relative, timestamp],
  );
}
