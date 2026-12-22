import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { coordinateId, type JourneyIntent } from "@openmapx/core";
import { useTranslations } from "next-intl";

export function TripPreview({ intent, share = false }: { intent: JourneyIntent; share?: boolean }) {
  const t = useTranslations("saved");
  return (
    <Box sx={{ my: 1 }}>
      <Typography variant="body2" color="textSecondary">
        {t(share ? "shareTripPreview" : "saveTripPreview")}
      </Typography>
      <Typography
        component="ol"
        variant="body2"
        sx={{ mt: 1, pl: 3, fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" }}
      >
        {intent.waypoints.map(({ lat, lng }, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: This frozen preview can visit one point repeatedly.
          <li key={`${lat},${lng},${index}`}>{coordinateId([lng, lat])}</li>
        ))}
      </Typography>
    </Box>
  );
}
