"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import Typography from "@mui/material/Typography";
import { isApiClientError } from "@openmapx/core";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { ResultNotice } from "@/components/ui/ResultNotice";
import { BRAND } from "@/integration-api/runtime/theme";

export const GROUND_FALLBACK_MODES = ["walking", "cycling", "driving", "motorcycle"] as const;
export type GroundFallbackMode = (typeof GROUND_FALLBACK_MODES)[number];

export type PlanStatus = "loading" | "error" | "empty" | "ready";

/** One planner's answer as the results area shows it. */
export interface PlanState<T> {
  status: PlanStatus;
  data: T | undefined;
  error: unknown;
  /** The latest request failed and `data` is an earlier answer to the same one. */
  outdated: boolean;
  retrying: boolean;
  retry: () => void;
}

interface PlanQuery<T> {
  data: T | undefined;
  isLoading: boolean;
  isError: boolean;
  isFetching?: boolean;
  error?: unknown;
  refetch?: () => unknown;
}

/**
 * A planner query's state: loading until it has an answer (and again while a
 * failed plan retries), then its error, an empty answer, or ready. An answer
 * stays when a later request for the same trip fails.
 */
export function planState<T>(query: PlanQuery<T>, isEmpty: (data: T) => boolean): PlanState<T> {
  const { data, isLoading, isError, isFetching } = query;
  const status: PlanStatus =
    isLoading || (!data && (!isError || isFetching))
      ? "loading"
      : !data
        ? "error"
        : isEmpty(data)
          ? "empty"
          : "ready";
  return {
    status,
    data,
    error: query.error,
    outdated: isError && data !== undefined,
    retrying: isError && Boolean(isFetching),
    retry: () => void query.refetch?.(),
  };
}

/** What a person can do when no route came back. */
export interface RouteRecoveryActions {
  /** Whether the server plans trips of this kind at all; without, trying again is pointless. */
  offered: boolean;
  onEditOrigin: () => void;
  onEditDestination: () => void;
  modes: GroundFallbackMode[];
  onSelectMode: (mode: GroundFallbackMode) => void;
  /** Other routing engines that can plan the same trip. */
  engines: readonly { integrationId: string; name: string }[];
  onSelectEngine: (integrationId: string) => void;
}

function OtherEngines({ actions }: { actions: RouteRecoveryActions }) {
  const t = useTranslations("directions");
  return actions.engines.map((engine) => (
    <Button
      key={engine.integrationId}
      size="small"
      onClick={() => actions.onSelectEngine(engine.integrationId)}
    >
      {t("tryEngine", { name: engine.name })}
    </Button>
  ));
}

/** The text for a trip no engine plans as asked, where asking again changes nothing. */
function declinedText(error: unknown) {
  const { code } = ((isApiClientError(error) && error.payload) || {}) as { code?: unknown };
  if (code === "ROUTE_TOO_FAR") return "routeTooFar";
  return code === "ROUTE_OPTIONS_UNSUPPORTED" ? "routeOptionsUnsupported" : undefined;
}

/** The text for a trip that could not be planned. */
export function planErrorText(error: unknown) {
  const unavailable = isApiClientError(error) && [502, 503, 504].includes(error.status);
  return declinedText(error) ?? (unavailable ? "routeServiceUnavailable" : "routeRequestFailed");
}

function RouteRecovery({
  failed,
  emptyText = "noRoutesFound",
  error,
  onRetry,
  actions,
}: {
  failed: boolean;
  emptyText?: "noRoutesFound" | "routeTooFar" | "routeOptionsUnsupported";
  error?: unknown;
  onRetry?: () => void;
  actions: RouteRecoveryActions;
}) {
  const t = useTranslations("directions");
  const tc = useTranslations("common");
  if (failed && !actions.offered) {
    return (
      <Typography
        variant="body2"
        sx={{ px: 2, py: 3, textAlign: "center", color: "text.secondary" }}
      >
        {t("notOffered")}
      </Typography>
    );
  }
  return (
    <Box sx={{ px: 2, py: 3, textAlign: "center" }}>
      <Typography variant="body2" sx={{ color: failed ? "error.main" : "text.secondary" }}>
        {t(failed ? planErrorText(error) : emptyText)}
      </Typography>
      {failed ? (
        <Box sx={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 1, mt: 1 }}>
          <Button size="small" onClick={onRetry}>
            {tc("retry")}
          </Button>
          <OtherEngines actions={actions} />
        </Box>
      ) : (
        <Box sx={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 1, mt: 1 }}>
          <Button size="small" onClick={actions.onEditOrigin}>
            {t("changeOrigin")}
          </Button>
          <Button size="small" onClick={actions.onEditDestination}>
            {t("changeDestination")}
          </Button>
          {actions.modes.map((mode) => (
            <Button key={mode} size="small" onClick={() => actions.onSelectMode(mode)}>
              {t("tryMode", { mode: t(mode) })}
            </Button>
          ))}
          <OtherEngines actions={actions} />
        </Box>
      )}
    </Box>
  );
}

/** The empty-answer notice, for a list that shows it beside other content. */
export function NoRoutesFound({ actions }: { actions: RouteRecoveryActions }) {
  return <RouteRecovery failed={false} actions={actions} />;
}

/**
 * A planner's results area: a spinner while it plans, the failure with a
 * retry, the empty answer with ways out, and the results once ready.
 */
export function RouteResultStates({
  state,
  recovery,
  children,
}: {
  state: Omit<PlanState<unknown>, "data">;
  recovery: RouteRecoveryActions;
  children?: ReactNode;
}) {
  const tc = useTranslations("common");
  switch (state.status) {
    case "loading":
      return (
        <Box sx={{ display: "flex", justifyContent: "center", py: 4 }}>
          <CircularProgress size={28} sx={{ color: BRAND }} />
        </Box>
      );
    case "error": {
      const declined = declinedText(state.error);
      if (declined) return <RouteRecovery failed={false} emptyText={declined} actions={recovery} />;
      return <RouteRecovery failed error={state.error} onRetry={state.retry} actions={recovery} />;
    }
    case "empty":
      return <NoRoutesFound actions={recovery} />;
    case "ready":
      return (
        <>
          {state.outdated && (
            <Box sx={{ px: 2, py: 1 }}>
              <ResultNotice
                tone="info"
                action={{ label: tc("retry"), kind: "retry", onClick: state.retry }}
                pending={state.retrying}
              >
                {tc("refreshFailed")}
              </ResultNotice>
            </Box>
          )}
          {children}
        </>
      );
  }
}
