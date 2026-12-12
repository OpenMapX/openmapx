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
  const settings = useSettingsStore();
  const directions = useDirectionsStore((s) => s.linkedRouteDefaults ?? s);
  const navigation = useNavigationStore();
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
    const acknowledged = runtime.handshake.capabilities.carDestinationsAck;
    const pending = !!account && labels === undefined;
    const preserveSaved = pending && getStorage().getString(key) === account;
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
      recent: !pending && scopedRecent === recent ? recent : [],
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
    const json = JSON.stringify([payload, preserveSaved, acknowledged]);
    if (delivery.current?.client === client && delivery.current.json === json) return;
    clearTimeout(delivery.current?.timer);
    const current: NonNullable<typeof delivery.current> = { client, json };
    delivery.current = current;
    if (!acknowledged) {
      // A legacy shell cannot attest to the owner of its saved data.
      client.send("destinations.update", payload);
      return;
    }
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
  }, [runtime, account, labels, recent, locale, settings, directions, navigation]);
  return null;
}
