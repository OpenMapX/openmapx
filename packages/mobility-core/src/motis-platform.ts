const DELFI_PREFIX = /^(?:de-DELFI|de_DELFI)_/;
/** Exact upstream defects captured 2026-11-06; never infer a passenger track from an ID. */
const BAD_CODES: Readonly<Record<string, string>> = {
  "de:05362:87303:2:23": "37",
  "de:05315:14201:7:73": "78",
  "de:05315:11901:7:74": "87",
  "de:05315:19201:7:73": "81",
  "de:05316:21101:7:75": "80",
};
/**
 * Eastern Westphalia's timetables count rail platforms from 91 instead of giving the signed ones,
 * captured 2026-12-27: trains planned at "94" in Bielefeld stop at 4, one at "93" in Minden at 11.
 */
const COUNTED_CODE = /^de:057\d{2}:\d+:\d+:(9[1-9])$/;

/**
 * The platform as signed at the stop: "3" for "Gl. 3", which only some timetables write.
 * Undefined for a code known to be wrong there.
 */
export function motisTrack(
  stopId: string | undefined,
  track: string | undefined,
): string | undefined {
  const code = track?.replace(/^(?:Gl\.|Gleis) *(?=\d)/i, "");
  if (!code || !stopId || !DELFI_PREFIX.test(stopId)) return code || undefined;
  const dhid = stopId.replace(DELFI_PREFIX, "");
  return BAD_CODES[dhid] === code || COUNTED_CODE.exec(dhid)?.[1] === code ? undefined : code;
}

/** The current and the planned platform of a MOTIS place. */
export function motisPlatform(place: { stopId?: string; track?: string; scheduledTrack?: string }) {
  const scheduledPlatform = motisTrack(place.stopId, place.scheduledTrack);
  const current = motisTrack(place.stopId, place.track);
  return { platform: current ?? scheduledPlatform, scheduledPlatform };
}
