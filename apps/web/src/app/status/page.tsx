import Box from "@mui/material/Box";
import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import StatusDashboard from "./StatusDashboard";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("systemStatus");
  return { title: `${t("title")} — OpenMapX`, robots: "noindex" };
}

export default function StatusPage() {
  return (
    <Box
      component="main"
      sx={{ height: "100dvh", overflow: "auto", bgcolor: "background.default", px: 2, py: 4 }}
    >
      <StatusDashboard />
    </Box>
  );
}
