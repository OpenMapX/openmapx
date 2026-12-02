/** Produced only by the predicted bake's read-only input stage, before any
 * map refresh, file publication or host operation is attempted. The cause's
 * message is kept in its own, so the one log line names the failed read. */
export class PredictedTrafficInputError extends Error {
  constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`Predicted traffic inputs are unavailable: ${reason}`, { cause });
  }
}
