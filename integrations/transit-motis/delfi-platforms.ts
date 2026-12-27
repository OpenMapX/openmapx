const DELFI_STOP = /^(?:de-DELFI|de_DELFI)_(de:\d{5}:\d+)(?::[A-Za-z0-9]+){0,2}$/;

export function delfiStationRoot(rawStopId: string): string | undefined {
  return DELFI_STOP.exec(rawStopId)?.[1];
}

export function delfiTripIdentity(
  id: string,
  legs: readonly {
    tripShortName?: string;
    routeShortName?: string;
    routeId?: string;
    source?: string;
  }[],
) {
  const [, year, month, day, feedTag] =
    /^(\d{4})(\d{2})(\d{2})_\d{2}:\d{2}_(de-DELFI|de_DELFI)_/.exec(id) ?? [];
  const leg = legs[0];
  if (
    !feedTag ||
    legs.length !== 1 ||
    !/^\d{1,6}$/.test(leg?.tripShortName ?? "") ||
    !leg?.routeShortName ||
    !leg.routeId
  )
    return undefined;
  if (leg.source && !leg.source.startsWith("de_DELFI.gtfs.zip/")) return undefined;
  const serviceDate = `${year}-${month}-${day}`;
  const date = new Date(`${serviceDate}T12:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== serviceDate)
    return undefined;
  return {
    serviceDate,
    trainNumber: String(Number(leg.tripShortName)),
    lineName: leg.routeShortName,
    routeId: leg.routeId,
    feedTag,
  };
}
