"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { freshSignInHref } from "@/components/auth/freshSignIn";
import { PageFrame } from "@/components/ui/PageFrame";

/** Takes the place of the administration until an administrator signs in with the second factor. */
export function AdminSignInRequired() {
  const t = useTranslations("adminShared");
  const tAccount = useTranslations("account.freshSignIn");
  const pathname = usePathname();
  const query = useSearchParams().toString();
  const returnPath = query ? `${pathname}?${query}` : pathname;
  return (
    <PageFrame card>
      <Typography component="h1" variant="h5" sx={{ mb: 1 }}>
        {t("signInRequired.title")}
      </Typography>
      <Typography variant="body2" sx={{ mb: 3 }}>
        {t("signInRequired.body")}
      </Typography>
      <Box sx={{ display: "flex", gap: 1.5, flexWrap: "wrap" }}>
        <Button variant="contained" href={freshSignInHref(returnPath)}>
          {tAccount("signInAgain")}
        </Button>
        <Button component={Link} href="/">
          {t("backToMap")}
        </Button>
      </Box>
    </PageFrame>
  );
}
