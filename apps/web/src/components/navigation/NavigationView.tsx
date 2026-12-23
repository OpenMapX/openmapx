"use client";

import { useNavigationStore } from "@openmapx/core";
import { useNavigationSessionPersistence } from "@/lib/navigation/useNavigationSessionPersistence";
import { useWarmChunksOnIdle } from "@/lib/warmChunksOnIdle";
import { LiveNavigationView } from "./LiveNavigationView";
import { NavigationConnectivityTracker } from "./NavigationConnectivityTracker";
import { NavigationSessionResumeDialog } from "./NavigationSessionResumeDialog";
import { groundNavigationView, transitNavigationView } from "./navigationViews";

// A trip must resume, and a planned one start, without a connection.
const OFFLINE_VIEWS = [groundNavigationView.load, transitNavigationView.load];

/**
 * The gate: picks which of three ground-navigation roots to show — the
 * resume prompt, nothing, or the live chrome — from `status`/`kind` alone, so
 * nothing those roots do ever re-renders this component or each other.
 * `useNavigationSessionPersistence` stays here and stays unconditional (not
 * gated on `active`) because it is what detects a pending session while idle,
 * which is what makes the resume prompt possible in the first place.
 */
export function NavigationView() {
  const status = useNavigationStore((s) => s.status);
  const kind = useNavigationStore((s) => s.kind);
  const session = useNavigationSessionPersistence();
  useWarmChunksOnIdle(OFFLINE_VIEWS);

  // Ground nav only; transit navigation is handled by TransitNavigationView.
  const active = status !== "idle" && kind === "ground";

  return (
    <>
      <NavigationConnectivityTracker />
      {session.pending && status === "idle" && kind === "ground" ? (
        <NavigationSessionResumeDialog
          snapshot={session.pending}
          coverage={session.coverage}
          onResume={session.accept}
          onDiscard={() => void session.discard()}
        />
      ) : active ? (
        <LiveNavigationView
          view={groundNavigationView}
          viewProps={{ coverage: session.coverage }}
        />
      ) : null}
    </>
  );
}
