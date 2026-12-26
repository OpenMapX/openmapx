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
import {
  type CarDestination,
  carDestinationSchema,
  carDestinationsSchema,
} from "@openmapx/core/navigation";
import { useLocale } from "next-intl";
import { useEffect, useRef } from "react";
import { scopeRecentDestinations, useRecentSearchStore } from "@/stores/recentSearchStore";
import { useMobileRuntimeContext } from "./MobileRuntimeProvider";

const MAX_CAR_SAVED_DESTINATIONS = 50;

/** Publishes only coordinate-bearing saved data, never cookies or account credentials. */
export function CarDestinationsPublisher() {
  const delivery = useRef<{
    client: unknown;
    json: string;
    timer?: ReturnType<typeof setTimeout>;
  } | null>(null);
  useEffect(
    () => () => {
      clearTimeout(delivery.current?.timer);
      delivery.current = null;
    },
    [],
  );
  const runtime = useMobileRuntimeContext();
  const account = sessionOwner(useSession());
  const { data: labels } = useCarSavedPlaces(
    runtime.state === "native-compatible" && !!runtime.handshake?.capabilities.carDestinations,
  );
  const recent = useRecentSearchStore((s) => s.destinations);
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);
  const avoidIncidents = useSettingsStore((s) => s.avoidIncidents);
  const voiceGuidanceTiming = useSettingsStore((s) => s.voiceGuidanceTiming);
  const avoidHighways = useDirectionsStore((s) => (s.linkedRouteDefaults ?? s).avoidHighways);
  const avoidTolls = useDirectionsStore((s) => (s.linkedRouteDefaults ?? s).avoidTolls);
  const avoidFerries = useDirectionsStore((s) => (s.linkedRouteDefaults ?? s).avoidFerries);
  const voiceEnabled = useNavigationStore((s) => s.voiceEnabled);
  const keepScreenOn = useNavigationStore((s) => s.keepScreenOn);
  useEffect(() => {
    const client = runtime.client;
    const scopedRecent = account === undefined ? [] : scopeRecentDestinations(account);
    if (
      account === undefined ||
      !client ||
      runtime.state !== "native-compatible" ||
      !runtime.handshake?.capabilities.carDestinations
    ) {
      clearTimeout(delivery.current?.timer);
      delivery.current = null;
      return;
    }
    // The session boundary remounts this component, and recent history may
    // already be scoped to the new user before the bridge negotiates.
    const key = STORAGE_KEYS.carDestinationsAccount.key;
    const pending = !!account && labels === undefined;
    const preserveSaved = pending && getStorage().getString(key) === account;
    const saved: CarDestination[] = [];
    if (account && labels) {
      for (const place of labels) {
        if (saved.length >= MAX_CAR_SAVED_DESTINATIONS) break;
        const parsed = carDestinationSchema.safeParse({
          id: place.id,
          label: place.name.slice(0, 160),
          coordinates: [place.lng, place.lat],
        });
        if (parsed.success) saved.push(parsed.data);
      }
    }
    const payload = carDestinationsSchema.parse({
      account,
      saved,
      recent: !pending && scopedRecent === recent ? recent : [],
      locale: locale === "de" ? "de" : "en",
      units,
      avoidHighways,
      avoidTolls,
      avoidFerries,
      avoidClosures: avoidIncidents,
      voiceEnabled,
      keepScreenOn,
      voiceTiming: voiceGuidanceTiming,
    });
    const json = JSON.stringify([payload, preserveSaved]);
    if (delivery.current?.client === client && delivery.current.json === json) return;
    clearTimeout(delivery.current?.timer);
    const current: NonNullable<typeof delivery.current> = { client, json };
    delivery.current = current;
    const publish = async () => {
      try {
        await client.request("destinations.update", { ...payload, preserveSaved });
      } catch {
        if (delivery.current === current) current.timer = setTimeout(publish, 2000);
        return;
      }
      if (delivery.current !== current) return;
      try {
        if (account) getStorage().setString(key, account);
        else getStorage().remove(key);
      } catch {
        // An unknown marker forces replacement on the next mount.
      }
    };
    void publish();
  }, [
    runtime,
    account,
    labels,
    recent,
    locale,
    units,
    avoidHighways,
    avoidTolls,
    avoidFerries,
    avoidIncidents,
    voiceEnabled,
    keepScreenOn,
    voiceGuidanceTiming,
  ]);
  return null;
}
