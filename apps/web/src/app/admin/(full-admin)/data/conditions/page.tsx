import type { Metadata } from "next";
import { ConditionsPage } from "@/components/admin/conditions/ConditionsPage";
import { adminPageMetadata } from "@/lib/admin/adminPageMetadata";

export function generateMetadata(): Promise<Metadata> {
  return adminPageMetadata("conditions");
}
export default function Page() {
  return <ConditionsPage />;
}
