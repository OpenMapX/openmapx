import { create } from "zustand";

/**
 * How the user's last attempt to end a trip failed, if it did.
 *
 * `refused`: the session answered that it did not end the trip, so it is still
 * running with location and voice. `unconfirmed`: it did not answer in time, so
 * the trip may or may not have ended. Every End control reports here, and
 * each failure gets its own `id`, so a second failure while the first notice
 * is still showing is shown again rather than lost.
 */
export type TripEndFailureKind = "refused" | "unconfirmed";

interface TripEndFailureState {
  failure: { id: number; kind: TripEndFailureKind } | null;
  report(kind: TripEndFailureKind): void;
  dismiss(): void;
}

export const useTripEndFailure = create<TripEndFailureState>((set) => ({
  failure: null,
  report: (kind) => set((state) => ({ failure: { id: (state.failure?.id ?? 0) + 1, kind } })),
  dismiss: () => set({ failure: null }),
}));
