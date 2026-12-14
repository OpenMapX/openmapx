import type { Metadata } from "next";
import { BackupsPage } from "@/components/admin/services/BackupsPage";
import { adminPageMetadata } from "@/lib/admin/adminPageMetadata";
export function generateMetadata(): Promise<Metadata> {
  return adminPageMetadata("backups");
}
export default function Page() {
  return <BackupsPage />;
}
