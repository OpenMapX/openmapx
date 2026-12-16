"use client";
import Alert from "@mui/material/Alert";
import Stack from "@mui/material/Stack";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccountAdmin } from "@/lib/admin/accountAdmin";
import { serviceAdminQueries } from "@/lib/admin/serviceAdmin";
import { useAdminQueryState } from "@/lib/admin/useAdminQueryState";
import { useActivityClient } from "../activity/activityQueries";
import { TransitCredentialsSection } from "../services/TransitCredentialsSection";
import { TransitSourcesSection } from "../services/TransitSourcesSection";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { LockfileCard } from "./LockfileCard";
import { MotisTransitousSection, SharedMobilitySourcesSection } from "./TransitMobilitySections";
import { TransitPipelinePage } from "./TransitPipelinePage";

const TABS = ["sources", "catalog", "credentials", "pipeline", "mobility"] as const;
export function TransitWorkspace() {
  const { apiUrl, actorId } = useAccountAdmin();
  return <TransitView key={`${apiUrl}:${actorId}`} apiUrl={apiUrl} />;
}
function TransitView({ apiUrl }: { apiUrl: string }) {
  const t = useTranslations("adminTransit");
  const { params, update } = useAdminQueryState();
  const raw = params.get("tab");
  const tab = TABS.find((value) => value === raw) ?? "sources";
  return (
    <Stack sx={{ gap: 2 }}>
      <AdminPageHeader title={t("transit")} subtitle={t("sourcesReviewedCatalogPinsCredentials")} />
      <Tabs
        value={tab}
        onChange={(_, value: string) => update({ tab: value })}
        variant="scrollable"
        scrollButtons="auto"
        aria-label={t("transitSections")}
      >
        {TABS.map((value) => (
          <Tab
            key={value}
            value={value}
            id={`transit-tab-${value}`}
            aria-controls={`transit-panel-${value}`}
            label={t("transitTab", { tab: value })}
          />
        ))}
      </Tabs>
      <div role="tabpanel" id={`transit-panel-${tab}`} aria-labelledby={`transit-tab-${tab}`}>
        {tab === "sources" && (
          <div id="transit-sources">
            <TransitSourcesSection apiUrl={apiUrl} />
          </div>
        )}
        {tab === "catalog" && <LockfileCard />}
        {tab === "credentials" && <TransitCredentialsSection />}
        {tab === "pipeline" && <TransitPipelinePage showHeader={false} />}
        {tab === "mobility" && <MobilityView />}
      </div>
    </Stack>
  );
}
export function TransitMobilityView() {
  return <MobilityView />;
}
function MobilityView() {
  const t = useTranslations("adminTransit");
  const { client, apiUrl } = useActivityClient();
  const query = useQuery({ ...serviceAdminQueries(client, apiUrl).data(), refetchInterval: 30000 });
  return (
    <Stack sx={{ gap: 2 }}>
      {query.isError && <Alert severity="error">{t("motisEvidenceIsUnavailable")}</Alert>}
      {query.data && <MotisTransitousSection status={query.data.motisTransitous} />}
      <SharedMobilitySourcesSection apiUrl={apiUrl} />
    </Stack>
  );
}
