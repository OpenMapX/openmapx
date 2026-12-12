import type { BBox } from "@openmapx/core";
import {
  captureTransitContributors,
  createManifestAttribution,
  type IntegrationContext,
  type RealtimeProvider,
} from "@openmapx/integration-framework";
import { freshnessNow } from "@openmapx/mobility-core/freshness";
import { withAttribution } from "@openmapx/mobility-core/result";
import { createRisClient, type RisClient } from "@openmapx/mobility-core/ris-client";
import { trainNumberOf } from "@openmapx/mobility-core/scheduled-journey";
import type { LiveTransitVehicle } from "@openmapx/mobility-core/transit";

interface RisTransportInfo {
  journeyName?: string;
  journeyNumber?: number;
  category?: string;
}

interface RisJourneyPositionEntry {
  journeyID: string;
  latitude: number;
  longitude: number;
  direction?: number;
  speed?: number;
  info?: {
    transportAtStart?: RisTransportInfo;
    origin?: { name?: string };
    destination?: { name?: string };
  };
  meta?: { timeCreated?: string };
}

interface RisPositionsResponse {
  positions?: RisJourneyPositionEntry[];
}

interface RisEmulatedEntry extends RisJourneyPositionEntry {
  category?: string;
}

interface RisEmulatedResponse {
  positions?: RisEmulatedEntry[];
}

const PROVIDER_ID = "db-ris-maps";
const GERMANY_BBOX: BBox = [5.87, 47.27, 15.04, 55.06];

function parseAdministrationIds(raw: unknown): string[] {
  return String(raw ?? "80,81")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function isInsideBbox(bbox: BBox, lng: number, lat: number): boolean {
  return lng >= bbox[0] && lng <= bbox[2] && lat >= bbox[1] && lat <= bbox[3];
}

function toLiveVehicle(
  entry: RisJourneyPositionEntry,
  isEmulated = false,
): LiveTransitVehicle | null {
  if (
    !Number.isFinite(entry.latitude) ||
    !Number.isFinite(entry.longitude) ||
    entry.latitude < -90 ||
    entry.latitude > 90 ||
    entry.longitude < -180 ||
    entry.longitude > 180
  ) {
    return null;
  }

  const transport = entry.info?.transportAtStart;
  const category =
    transport?.category ?? (isEmulated ? (entry as RisEmulatedEntry).category : undefined);
  const fallbackJourneyName = [category, transport?.journeyNumber].filter(Boolean).join(" ");
  const journeyName = transport?.journeyName || fallbackJourneyName || entry.journeyID;
  // RIS states the run's public train number; an answer without it may still name it.
  const trainNumber =
    typeof transport?.journeyNumber === "number" &&
    Number.isSafeInteger(transport.journeyNumber) &&
    transport.journeyNumber > 0
      ? String(transport.journeyNumber)
      : trainNumberOf(transport?.journeyName);
  const origin = entry.info?.origin?.name;
  const destination = entry.info?.destination?.name;
  const secondaryLabel = origin && destination ? `${origin} -> ${destination}` : undefined;

  return {
    id: `${PROVIDER_ID}:${entry.journeyID}`,
    provider: PROVIDER_ID,
    sourceId: PROVIDER_ID,
    mode: "rail",
    displayLabel: journeyName,
    secondaryLabel,
    // An emulated position is DB's own estimate from the timetable, not a fix.
    positionKind: isEmulated ? "interpolated" : "observed",
    tripId: `ris:${entry.journeyID}`,
    ...(trainNumber ? { trainNumber } : {}),
    lat: entry.latitude,
    lng: entry.longitude,
    bearing: entry.direction ?? undefined,
    speed: entry.speed != null ? entry.speed / 3.6 : undefined,
    label: secondaryLabel ? `${journeyName}\n${secondaryLabel}` : journeyName,
    updatedAt: entry.meta?.timeCreated ?? new Date().toISOString(),
  };
}

async function readPositions(risClient: RisClient, administrationIds: string[]) {
  const body = { administrationIDs: administrationIds };
  const [liveResult, emulatedResult] = await Promise.allSettled([
    risClient.post<RisPositionsResponse>("maps", "/journey-positions/", body),
    risClient.post<RisEmulatedResponse>("maps", "/journey-positions/emulated", body),
  ]);

  const liveEntries = liveResult.status === "fulfilled" ? (liveResult.value.positions ?? []) : [];
  const emulatedEntries =
    emulatedResult.status === "fulfilled" ? (emulatedResult.value.positions ?? []) : [];

  return { liveEntries, emulatedEntries };
}

function vehiclesInBox(
  { liveEntries, emulatedEntries }: Awaited<ReturnType<typeof readPositions>>,
  bbox: BBox,
): LiveTransitVehicle[] {
  const byJourneyId = new Map<string, LiveTransitVehicle>();
  for (const entry of emulatedEntries) {
    if (!isInsideBbox(bbox, entry.longitude, entry.latitude)) continue;
    const vehicle = toLiveVehicle(entry, true);
    if (!vehicle) continue;
    byJourneyId.set(entry.journeyID, vehicle);
  }
  for (const entry of liveEntries) {
    if (!isInsideBbox(bbox, entry.longitude, entry.latitude)) continue;
    const vehicle = toLiveVehicle(entry, false);
    if (!vehicle) continue;
    byJourneyId.set(entry.journeyID, vehicle);
  }

  return [...byJourneyId.values()];
}

export function setup(ctx: IntegrationContext): void {
  const attribution = createManifestAttribution();
  ctx.onActivate(() => {
    attribution.set(ctx.manifest.dataSources ?? []);
  });
  const risClient = createRisClient(
    {
      clientId: ctx.config.clientId as string | undefined,
      apiKey: ctx.config.apiKey as string | undefined,
    },
    ctx.http,
  );

  const administrationIds = parseAdministrationIds(ctx.config.administrationIds);

  // Both POST bodies are national. Share only concurrent reads in this
  // provider setup and host cache epoch. Never persist the national feed.
  const positionsKey = `positions:${crypto.randomUUID()}`;
  const provider: RealtimeProvider = {
    id: "live-transit-db-ris",
    coverage: { bbox: GERMANY_BBOX },
    priority: 20,
    attribution: attribution.all(),
    capabilities: {
      vehiclePositions: true,
      alerts: { byStop: false, byRoute: false, byBbox: false },
      tripUpdates: false,
    },
    async getVehiclePositions(bbox: BBox) {
      const data = risClient.isConfigured()
        ? vehiclesInBox(
            await ctx.cache.withCache(
              positionsKey,
              0,
              () => readPositions(risClient, administrationIds),
              undefined,
              () => false,
            ),
            bbox,
          )
        : [];
      return withAttribution(
        captureTransitContributors(data, attribution.all()),
        attribution.all(),
        freshnessNow({ hasRealtimeData: true }),
      );
    },
  };

  ctx.registerRealtimeProvider(provider);
}
