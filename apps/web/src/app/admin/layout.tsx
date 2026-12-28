import { serverApiUrl } from "@openmapx/core/server-api";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getMessages } from "next-intl/server";
import type { ReactNode } from "react";
import { AdminLayout } from "@/components/admin/AdminLayout";
import { AdminMessagesProvider } from "@/components/admin/AdminMessagesProvider";
import { AdminSignInRequired } from "@/components/admin/AdminSignInRequired";
import { adminPageMessages } from "@/i18n/pageMessages";
import { readAdminDeployment } from "@/lib/admin/serverDeployment";

async function getAdminSession() {
  const cookieStore = await cookies();
  const res = await fetch(`${serverApiUrl()}/api/me`, {
    headers: { cookie: cookieStore.toString() },
    cache: "no-store",
  });

  if (!res.ok) return null;
  return res.json() as Promise<{
    user: { id: string; name: string; email: string; image?: string; role?: string };
  }>;
}

export default async function AdminRootLayout({ children }: { children: ReactNode }) {
  const cookieStore = await cookies();
  const cookieHeader = cookieStore.toString();

  const session = await getAdminSession();

  if (session?.user.role !== "admin") {
    redirect("/");
  }

  const { selfHosted, secondFactorRequired } = await readAdminDeployment(cookieHeader);

  // The root layout leaves admin copy out of public pages; admin pages add it to the public catalogue.
  return (
    <AdminMessagesProvider messages={adminPageMessages(await getMessages())}>
      {secondFactorRequired ? (
        <AdminSignInRequired />
      ) : (
        <AdminLayout user={session.user} selfHosted={selfHosted}>
          {children}
        </AdminLayout>
      )}
    </AdminMessagesProvider>
  );
}
