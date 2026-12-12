/**
 * `FIXTURE_API_STATUS`, the status `/api/status` answers instead of a normal
 * status, or `undefined` when unset. Anything but an HTTP error status stops
 * the server here instead of failing on the first request.
 */
export function fixtureApiStatus(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const status = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(status) || status < 400 || status > 599) {
    throw new Error(
      `FIXTURE_API_STATUS must be an HTTP error status from 400 to 599, not ${JSON.stringify(raw)}.`,
    );
  }
  return status;
}
