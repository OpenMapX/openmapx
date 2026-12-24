import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import { getTranslations } from "next-intl/server";

/** The page for an address, or a share link, that leads nowhere, with a way to the map. */
export async function NotFoundMessage({ share = false }: { share?: boolean }) {
  const t = await getTranslations("notFound");
  return (
    <Box
      component="main"
      sx={{
        display: "flex",
        minHeight: "100dvh",
        alignItems: "center",
        justifyContent: "center",
        px: 3,
        py: 5,
      }}
    >
      <Box sx={{ width: "100%", maxWidth: 448, textAlign: "center" }}>
        <Typography component="h1" variant="h5" sx={{ fontWeight: 700, mb: 1 }}>
          {t(share ? "shareTitle" : "title")}
        </Typography>
        <Typography variant="body1" sx={{ color: "text.secondary", mb: 3 }}>
          {t(share ? "shareBody" : "body")}
        </Typography>
        <Button variant="contained" href="/">
          {t("openMap")}
        </Button>
      </Box>
    </Box>
  );
}
