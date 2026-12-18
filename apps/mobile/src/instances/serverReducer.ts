export type ServerError =
  | "invalidServer"
  | "hostConflict"
  | "unreachable"
  | "updateRequired"
  | "intakeUnavailable"
  | "pendingIntake"
  | "cleanupFailed"
  | "removeTrip"
  | "clearFailed"
  | "activeTrip"
  | "serverStorageError";
export type ServerState =
  | { step: "list"; error?: ServerError }
  | { step: "edit"; input: string; error?: ServerError }
  | { step: "endTrip"; origin: string; sessionId: string }
  | { step: "checking" | "confirm" | "saving"; origin: string };

type Action =
  | { type: "edit"; input: string }
  | { type: "check" | "select"; origin: string }
  | { type: "checked"; origin: string; result: "ok" | "unreachable" | "updateRequired" }
  | { type: "endTrip"; origin: string; sessionId: string }
  | { type: "failed"; error: ServerError }
  | { type: "back" };

export function serverReducer(state: ServerState, action: Action): ServerState {
  switch (action.type) {
    case "back":
      return state.step === "saving" ? state : { step: "list" };
    case "edit":
      return { step: "edit", input: action.input };
    case "check":
      return { step: "checking", origin: action.origin };
    case "checked":
      if (state.step !== "checking" || state.origin !== action.origin) return state;
      return action.result === "ok"
        ? { step: "confirm", origin: state.origin }
        : { step: "edit", input: state.origin, error: action.result };
    case "endTrip":
      return { step: "endTrip", origin: action.origin, sessionId: action.sessionId };
    case "select":
      return { step: "saving", origin: action.origin };
    case "failed":
      return state.step === "edit"
        ? { ...state, error: action.error }
        : { step: "list", error: action.error };
  }
}
