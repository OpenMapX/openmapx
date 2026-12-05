import { fetchIntegrationMetadata, fetchLegalConfig } from "@openmapx/core/server-api";
import type { Metadata } from "next";
import { getLocale, getTranslations } from "next-intl/server";
import { LegalConfigUnavailable } from "@/components/legal/LegalConfigUnavailable";
import { LegalPageShell } from "@/components/legal/LegalPageShell";
import { privacyNav } from "./sections";

// Render per-request against the live API so the data-source / attribution
// tables reflect the integrations actually enabled at runtime (matching
// /licenses). Without this the page is statically built with the default
// enablement and never credits a runtime-enabled source like Overture.
export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("legal");
  return {
    title: `${t("privacyPolicy")} — OpenMapX`,
    description: t("privacyDescription"),
  };
}

export default async function PrivacyPage() {
  const locale = await getLocale();
  const sections = privacyNav(locale === "de" ? "de" : "en");
  const Content =
    locale === "de"
      ? (await import("./content.de")).default
      : (await import("./content.en")).default;

  const [metadata, legal] = await Promise.all([fetchIntegrationMetadata(), fetchLegalConfig()]);

  return (
    <LegalPageShell sections={legal ? sections : []}>
      {legal ? (
        <Content
          integrations={metadata ? metadata.integrations : null}
          disclosures={metadata?.disclosures ?? []}
          legal={legal}
        />
      ) : (
        <LegalConfigUnavailable />
      )}
    </LegalPageShell>
  );
}
