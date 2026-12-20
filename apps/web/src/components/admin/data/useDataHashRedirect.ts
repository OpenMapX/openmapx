"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { adminDataOperationHref } from "@/lib/admin/adminDataNavigation";

export function useDataHashRedirect(enabled: boolean): void {
  const router = useRouter();

  useEffect(() => {
    if (!enabled) return;
    const hash = window.location.hash;
    if (hash === "#transit-sources") router.replace("/admin/data/transit?tab=sources");
    else if (hash.startsWith("#operation-")) {
      const id = hash.slice(11);
      if (/^[a-z0-9-]{1,128}$/.test(id)) router.replace(adminDataOperationHref(id));
    }
  }, [enabled, router]);
}
