"use client";

import { PrivacyDataSection } from "@/components/auth/PrivacyDataSection";
import { useSettledSessionAuthority } from "@/providers/SessionAuthorityBoundary";

/** The requests of whoever is signed in, read again once it is known who that is. */
export function PrivacySettingsClient() {
  const { authorityKey } = useSettledSessionAuthority();
  return <PrivacyDataSection key={authorityKey} showTitle={false} />;
}
