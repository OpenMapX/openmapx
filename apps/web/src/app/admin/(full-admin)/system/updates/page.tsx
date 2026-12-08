import Stack from "@mui/material/Stack";
import { useTranslations } from "next-intl";
import { AdminPageHeader } from "@/components/admin/shared/AdminPageHeader";
import { SystemMaintenance } from "@/components/admin/system/SystemMaintenance";
import { UpdatesReleaseChannel } from "@/components/admin/system/UpdatesReleaseChannel";
export default function Page() {
  const t = useTranslations("adminPages");
  return (
    <Stack sx={{ gap: 2 }}>
      <AdminPageHeader title={t("updates.title")} subtitle={t("updates.subtitle")} />
      <UpdatesReleaseChannel />
      <SystemMaintenance section="updates" showHeader={false} />
    </Stack>
  );
}
