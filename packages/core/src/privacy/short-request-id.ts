/**
 * How people tell cases apart on screen. A request ID is a UUIDv7 and begins
 * with its time, so cases of the same minute share their first characters.
 */
export function shortRequestId(requestId: string): string {
  return requestId.slice(-8);
}
