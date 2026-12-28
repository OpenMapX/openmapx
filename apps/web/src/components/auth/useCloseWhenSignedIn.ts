"use client";

import { useSession } from "@openmapx/core";
import { useEffect, useRef } from "react";

/**
 * Closes an open sign-in dialog when the session lookup names an account. On a
 * slow connection people can open the dialog before that answer.
 */
export function useCloseWhenSignedIn(open: boolean, close: () => void) {
  const signedIn = Boolean(useSession().data?.user);
  const wasSignedIn = useRef(signedIn);
  useEffect(() => {
    const found = signedIn && !wasSignedIn.current;
    wasSignedIn.current = signedIn;
    if (found && open) close();
  }, [signedIn, open, close]);
}
