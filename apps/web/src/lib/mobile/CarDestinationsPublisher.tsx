"use client";
import {
  getStorage,
  STORAGE_KEYS,
  sessionOwner,
  useCarSavedPlaces,
  useDirectionsStore,
  useNavigationStore,
  useSession,
  useSettingsStore,
} from "@openmapx/core";
import { carDestinationSchema, carDestinationsSchema } from "@openmapx/core/navigation";
import { useLocale } from "next-intl";
import { useEffect, useRef } from "react";
import { scopeRecentDestinations, useRecentSearchStore } from "@/stores/recentSearchStore";
import { useMobileRuntimeContext } from "./MobileRuntimeProvider";

// Retain the latest dispatch across session remounts if Web Storage refuses writes.
let volatileAccount: string | null | undefined;

/** Publishes only coordinate-bearing saved data, never cookies or account credentials. */
export function CarDestinationsPublisher() {
  const delivered = useRef<{ client: unknown; json: string } | null>(null);
  const runtime = useMobileRuntimeContext();
  const account = sessionOwner(useSession());
  const { data: labels } = useCarSavedPlaces(
    runtime.state === "native-compatible" && !!runtime.handshake?.capabilities.carDestinations,
  );
  const recent = useRecentSearchStore((s) => s.destinations);
  const locale = useLocale();
  const settings = useSettingsStore();
  const directions = useDirectionsStore((s) => s.linkedRouteDefaults ?? s);
  const navigation = useNavigationStore();
  useEffect(() => {
    if (account === undefined) return;
    const scopedRecent = scopeRecentDestinations(account);
    if (
      !runtime.client ||
      runtime.state !== "native-compatible" ||
      !runtime.handshake?.capabilities.carDestinations
    )
      return;
    // The session boundary remounts this component, and recent history may
    // already be scoped to the new user before the bridge negotiates.
    const key = STORAGE_KEYS.carDestinationsAccount.key;
    const previous = volatileAccount === undefined ? getStorage().getString(key) : volatileAccount;
    if (account && labels === undefined && (!previous || previous === account)) return;
    const saved = account
      ? (labels ?? [])
          .flatMap((place) => {
            const parsed = carDestinationSchema.safeParse({
              id: place.id,
              label: place.name.slice(0, 160),
              coordinates: [place.lng, place.lat],
            });
            return parsed.success ? [parsed.data] : [];
          })
          .slice(0, 50)
      : [];
    const payload = carDestinationsSchema.parse({
      account,
      saved,
      recent: scopedRecent === recent ? recent : [],
      locale: locale === "de" ? "de" : "en",
      units: settings.units,
      avoidHighways: directions.avoidHighways,
      avoidTolls: directions.avoidTolls,
      avoidFerries: directions.avoidFerries,
      avoidClosures: settings.avoidIncidents,
      voiceEnabled: navigation.voiceEnabled,
      keepScreenOn: navigation.keepScreenOn,
      voiceTiming: settings.voiceGuidanceTiming,
    });
    const json = JSON.stringify(payload);
    if (delivered.current?.client === runtime.client && delivered.current.json === json) return;
    runtime.client.send("destinations.update", payload);
    if (account !== previous) {
      try {
        if (account) getStorage().setString(key, account);
        else getStorage().remove(key);
        volatileAccount = undefined;
      } catch {
        volatileAccount = account;
      }
    }
    delivered.current = { client: runtime.client, json };
  }, [runtime, account, labels, recent, locale, settings, directions, navigation]);
  return null;
}
