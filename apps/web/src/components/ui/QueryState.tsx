"use client";

import Box from "@mui/material/Box";
import CircularProgress from "@mui/material/CircularProgress";
import type { UseQueryResult } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { ResultNotice } from "@/components/ui/ResultNotice";

type QueryLike<T> = Pick<
  UseQueryResult<T>,
  "data" | "isError" | "isPending" | "isFetching" | "fetchStatus"
> & { refetch: () => unknown };

/**
 * Shows the answer of a query without mixing up its states: waiting, failed,
 * empty and out of date each look different, and only a successful answer can
 * say that there is nothing. Known data stays on screen when a refresh fails,
 * with a note that it may be old.
 */
export function QueryState<T>({
  query,
  children,
  loading,
  errorMessage,
  isEmpty,
  empty,
}: {
  query: QueryLike<T>;
  children: (data: T) => ReactNode;
  /** A placeholder in the shape of the content; a spinner without one. */
  loading?: ReactNode;
  /** What could not be loaded. */
  errorMessage?: string;
  isEmpty?: (data: T) => boolean;
  empty?: ReactNode;
}) {
  const t = useTranslations("common");
  const { data, isError, isFetching, isPending, fetchStatus, refetch } = query;
  const retry = { label: t("retry"), kind: "retry" as const, onClick: () => void refetch() };

  if (data === undefined) {
    if (isError) {
      return (
        <ResultNotice tone="error" action={retry} pending={isFetching}>
          {errorMessage ?? t("loadFailed")}
        </ResultNotice>
      );
    }
    // A query that is switched off has nothing to wait for.
    if (!isPending || fetchStatus === "idle") return null;
    return (
      loading ?? (
        <Box
          role="status"
          aria-label={t("loading")}
          sx={{ display: "grid", placeItems: "center", py: 3 }}
        >
          <CircularProgress size={24} />
        </Box>
      )
    );
  }

  return (
    <>
      {isError && (
        <ResultNotice tone="info" action={retry} pending={isFetching}>
          {t("refreshFailed")}
        </ResultNotice>
      )}
      {isEmpty?.(data) ? empty : children(data)}
    </>
  );
}
