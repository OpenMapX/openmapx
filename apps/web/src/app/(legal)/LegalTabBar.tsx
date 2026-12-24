"use client";

import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import NextLink from "next/link";
import { usePathname } from "next/navigation";

interface LegalTabBarProps {
  pages: { label: string; href: string }[];
}

export function LegalTabBar({ pages }: LegalTabBarProps) {
  const pathname = usePathname();

  // Support and account deletion share this bar but have no tab of their own.
  const currentTab = pages.find((p) => pathname.startsWith(p.href))?.href ?? false;

  return (
    <Tabs
      value={currentTab}
      sx={{
        px: 3,
        minHeight: 42,
        "& .MuiTab-root": {
          minHeight: 42,
          textTransform: "none",
          typography: "body2",
          fontWeight: 500,
          px: 2,
        },
      }}
    >
      {pages.map((p) => (
        <Tab key={p.href} value={p.href} label={p.label} component={NextLink} href={p.href} />
      ))}
    </Tabs>
  );
}
