"use client";

import Box from "@mui/material/Box";
import Skeleton from "@mui/material/Skeleton";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import type { Review } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { ReviewCard } from "./ReviewCard";

type SortKey = "newest" | "highest" | "lowest";

interface Props {
  reviews: Review[];
  currentUserPem?: string | null;
  onEdit?: (review: Review) => void;
  onDelete?: (review: Review) => void;
  onReport?: (review: Review) => void;
}

export function ReviewListLoading() {
  return (
    <Box>
      {[0, 1, 2].map((i) => (
        <Box key={i} sx={{ py: 2 }}>
          <Skeleton variant="circular" width={36} height={36} />
          <Skeleton variant="text" sx={{ mt: 1 }} />
          <Skeleton variant="text" width="80%" />
          <Skeleton variant="text" width="40%" />
        </Box>
      ))}
    </Box>
  );
}

export function ReviewList({ reviews, currentUserPem, onEdit, onDelete, onReport }: Props) {
  const t = useTranslations("place");
  const [sort, setSort] = useState<SortKey>("newest");

  const sorted = useMemo(() => {
    const list = [...reviews];
    list.sort((a, b) => {
      if (sort === "newest") return a.createdAt < b.createdAt ? 1 : -1;
      const sa = a.stars ?? 0;
      const sb = b.stars ?? 0;
      if (sort === "highest") return sb - sa;
      return sa - sb;
    });
    return list;
  }, [reviews, sort]);

  return (
    <Box>
      <Tabs value={sort} onChange={(_, v: SortKey) => setSort(v)} variant="standard">
        <Tab value="newest" label={t("sortNewest")} />
        <Tab value="highest" label={t("sortHighest")} />
        <Tab value="lowest" label={t("sortLowest")} />
      </Tabs>
      {sorted.map((review) => (
        <ReviewCard
          key={review.id}
          review={review}
          currentUserPem={currentUserPem}
          onEdit={onEdit}
          onDelete={onDelete}
          onReport={onReport}
        />
      ))}
    </Box>
  );
}
