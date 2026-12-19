"use client";

import { type RefObject, useEffect } from "react";
import type { AdminWorkspace } from "@/lib/admin/adminNavigation";

export function useAdminSidebarScroll(
  nav: RefObject<HTMLElement | null>,
  expandedByUser: RefObject<boolean>,
  expanded: AdminWorkspace | null,
  open: boolean,
): void {
  useEffect(() => {
    if (expandedByUser.current && expanded) {
      nav.current
        ?.querySelector('[aria-expanded="true"]')
        ?.parentElement?.scrollIntoView?.({ block: "nearest" });
    }
  }, [expanded, expandedByUser, nav]);

  useEffect(() => {
    if (open) nav.current?.querySelector("[aria-current]")?.scrollIntoView?.({ block: "nearest" });
  }, [open, nav]);
}
