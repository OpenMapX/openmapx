import Chip from "@mui/material/Chip";
import Stack from "@mui/material/Stack";
import type { ConditionsFeed } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";

const STATE_COLOR: Readonly<Record<string, "success" | "warning" | "error" | "info" | undefined>> =
  {
    approved: "success",
    review_required: "warning",
    withdrawn: "error",
    recovering: "warning",
    unused: "info",
    received: "info",
    paused: "info",
  };

/** How a feed stands, with what it waits for beside it. */
export function FeedStateChip({
  feed,
  denied = false,
}: {
  feed: ConditionsFeed;
  /** An administrator ended its approval, which the list of feeds does not tell. */
  denied?: boolean;
}) {
  const t = useTranslations("adminConditions");
  return (
    <Stack direction="row" sx={{ gap: 0.5, flexWrap: "wrap" }}>
      <Chip
        size="small"
        color={STATE_COLOR[feed.state] ?? "default"}
        variant={STATE_COLOR[feed.state] ? "filled" : "outlined"}
        label={t("state", { state: feed.state })}
      />
      {denied && <Chip size="small" color="error" variant="outlined" label={t("denied")} />}
      {feed.blocked === "received" && feed.state !== feed.blocked && (
        <Chip size="small" color="info" label={t("state", { state: feed.blocked })} />
      )}
      {feed.selected && feed.credentials && (
        <Chip
          size="small"
          color="warning"
          variant="outlined"
          label={t("gapShort", { reason: feed.credentials.reason })}
        />
      )}
      {feed.held && <Chip size="small" color="warning" variant="outlined" label={t("heldShort")} />}
    </Stack>
  );
}
