"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import { useDirectionsStore, useNavigationStore } from "@openmapx/core";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { BottomNotice } from "@/components/ui/BottomNotice";
import { type SharedTrip, useSharedTripStore } from "@/stores/sharedTripStore";

/** Looks a shared train connection up in the timetable and opens it in directions. */
export function SharedTripNotice() {
  const trip = useSharedTripStore((s) => s.trip);
  return trip && <TripNotice trip={trip} />;
}

type Problem =
  | "deferred"
  | "tripAmbiguous"
  | "tripBikeRequirement"
  | "tripInvalid"
  | "tripLookupFailed"
  | "tripMissingText"
  | "tripUnavailable";

function problemOf(error: unknown): Problem {
  const code = error instanceof Error && "code" in error ? error.code : null;
  if (code === "ambiguous") return "tripAmbiguous";
  if (code === "invalid") return "tripInvalid";
  return code === "not-found" ? "tripUnavailable" : "tripLookupFailed";
}

/** What speaks against replacing the current directions with a shared connection. */
function obstacle(): Problem | null {
  if (!["idle", "planning", "preview"].includes(useNavigationStore.getState().status))
    return "deferred";
  // The connection is reached on foot, so opening it would drop the bike.
  return useDirectionsStore.getState().requireBikeTransport ? "tripBikeRequirement" : null;
}

function TripNotice({ trip }: { trip: SharedTrip }) {
  const t = useTranslations("pwa.intake");
  const tCommon = useTranslations("common");
  const queryClient = useQueryClient();
  const { open, close } = useSharedTripStore.getState();
  const [problem, setProblem] = useState<Problem | null>(null);

  useEffect(() => {
    setProblem(null);
    if (trip.kind === "invalid-travel-plan") {
      setProblem(trip.reason === "missing-text" ? "tripMissingText" : "tripInvalid");
      return;
    }
    const abort = new AbortController();
    void (async () => {
      const blocked = obstacle();
      if (blocked) return setProblem(blocked);
      try {
        // Fetched here because few visits need the lookup.
        const { findSharedTrip, openSharedTrip } = await import(
          "@/components/panels/directions/sharedTrip"
        );
        const found = await findSharedTrip(trip.plan, queryClient, abort.signal);
        if (abort.signal.aborted) return;
        const meanwhile = obstacle();
        if (meanwhile) return setProblem(meanwhile);
        openSharedTrip(found, queryClient);
        close();
      } catch (error) {
        if (!abort.signal.aborted) setProblem(problemOf(error));
      }
    })();
    return () => abort.abort();
  }, [trip, queryClient, close]);

  return (
    <BottomNotice persistent open>
      {problem ? (
        <Alert severity="error" onClose={close} closeText={tCommon("close")}>
          {t(problem)}
          {trip.kind === "travel-plan" && (
            <Button
              color="inherit"
              onClick={() => open({ ...trip })}
              sx={{ display: "block", ml: -2, mt: 0.5 }}
            >
              {tCommon("retry")}
            </Button>
          )}
        </Alert>
      ) : (
        <Alert
          severity="info"
          icon={<CircularProgress size={20} color="inherit" />}
          action={
            <Button color="inherit" onClick={close}>
              {tCommon("cancel")}
            </Button>
          }
        >
          {t("tripLoading")}
        </Alert>
      )}
    </BottomNotice>
  );
}
