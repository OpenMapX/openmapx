import Box from "@mui/material/Box";
import Skeleton from "@mui/material/Skeleton";

/** Skeleton rows shown while the first results are loading. */
export function SuggestionSkeleton() {
  return [0, 1, 2].map((i) => (
    <Box key={i} sx={{ display: "flex", alignItems: "center", gap: 1.5, px: 2, py: 1.25 }}>
      <Skeleton variant="circular" width={20} height={20} />
      <Box sx={{ flex: 1 }}>
        <Skeleton variant="text" width="55%" height={16} />
        <Skeleton variant="text" width="35%" height={13} />
      </Box>
    </Box>
  ));
}
