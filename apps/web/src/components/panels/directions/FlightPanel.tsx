"use client";

import EditIcon from "@mui/icons-material/Edit";
import FlightTakeoffIcon from "@mui/icons-material/FlightTakeoff";
import Autocomplete from "@mui/material/Autocomplete";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import CircularProgress from "@mui/material/CircularProgress";
import FormControlLabel from "@mui/material/FormControlLabel";
import IconButton from "@mui/material/IconButton";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import type {
  AirportSearchHit,
  CabinClass,
  FlightEndpoint,
  FlightProviderInfo,
  FlightSearchParams,
} from "@openmapx/core";
import {
  buildFlightOpenUrl,
  estimateFlightMinutes,
  formatDuration,
  haversineDistance,
  useAirportSearch,
  useDebounce,
  useDirectionsStore,
  useFlightProviders,
  useNearestAirports,
} from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { type ChangeEvent, type ReactNode, useId, useMemo, useState } from "react";
import { FilterChip } from "@/components/ui/FilterChip";
import { Stepper } from "@/components/ui/Stepper";
import { useDateInput } from "@/components/ui/useDateInput";
import { useManagedTimeout } from "@/hooks/useTimers";
import { BRAND, RADIUS } from "@/integration-api/runtime/theme";
import { SectionLabel } from "../shared/SectionLabel";
import { useFlightEndpointsSync } from "./useFlightEndpointsSync";

type T = ReturnType<typeof useTranslations>;

const CABINS: { value: CabinClass; labelKey: string }[] = [
  { value: "economy", labelKey: "cabinEconomy" },
  { value: "premiumeconomy", labelKey: "cabinPremiumEconomy" },
  { value: "business", labelKey: "cabinBusiness" },
  { value: "first", labelKey: "cabinFirst" },
];

function ymd(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function addDays(d: Date, days: number): Date {
  const next = new Date(d);
  next.setDate(next.getDate() + days);
  return next;
}

/** An airport the reader picked, and the directions point it was picked for. */
interface AirportChoice {
  pointKey: string;
  airport: FlightEndpoint;
}

function hitToEndpoint(hit: AirportSearchHit): FlightEndpoint | null {
  if (!hit.iata) return null;
  return { iata: hit.iata, name: hit.name, coordinates: [hit.lng, hit.lat] };
}

const inputSx = {
  border: "1px solid",
  borderColor: "divider",
  borderRadius: RADIUS.field,
  px: 1.5,
  py: 0.75,
  typography: "body2",
  fontFamily: "inherit",
  color: "text.primary",
  bgcolor: "background.paper",
  outline: "none",
  "&:focus": { borderColor: BRAND },
  width: "100%",
  boxSizing: "border-box",
} as const;

/** Inline airport picker: shows the resolved airport with a "change" action,
 *  or an autocomplete input when editing / unresolved. */
function AirportField({
  icon,
  label,
  value,
  loading,
  onChange,
  t,
}: {
  icon: ReactNode;
  label: string;
  value: FlightEndpoint | null;
  loading: boolean;
  onChange: (e: FlightEndpoint) => void;
  t: T;
}) {
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState("");

  const debounced = useDebounce(query, 250);
  const { data } = useAirportSearch(debounced);
  const matches = (data?.matches ?? []).filter((m) => m.iata);

  const showInput = editing || (!value && !loading);

  return (
    <Box sx={{ position: "relative" }}>
      <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
        <Box sx={{ color: "text.secondary", display: "flex" }}>{icon}</Box>
        {showInput ? (
          <Autocomplete
            fullWidth
            freeSolo
            forcePopupIcon={false}
            inputValue={query}
            options={query === debounced ? matches.slice(0, 6) : []}
            filterOptions={(options) => options}
            getOptionKey={(option) => (typeof option === "string" ? option : option.id)}
            getOptionLabel={(option) =>
              typeof option === "string"
                ? option
                : [option.iata, option.name, option.municipality].filter(Boolean).join(" · ")
            }
            onInputChange={(_, text) => setQuery(text)}
            onBlur={() => setEditing(false)}
            onChange={(_, hit) => {
              if (!hit || typeof hit === "string") return;
              const endpoint = hitToEndpoint(hit);
              if (endpoint) onChange(endpoint);
              setEditing(false);
              setQuery("");
            }}
            renderInput={(params) => (
              <TextField
                {...params}
                autoFocus={editing}
                label={label}
                placeholder={t("searchAirport")}
              />
            )}
          />
        ) : loading ? (
          <Box sx={{ display: "flex", alignItems: "center", gap: 1, py: 0.75 }}>
            <CircularProgress size={14} sx={{ color: "text.disabled" }} />
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {t("nearestAirport")}…
            </Typography>
          </Box>
        ) : value ? (
          <Box
            sx={{
              flex: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 1,
              minWidth: 0,
            }}
          >
            <Box sx={{ minWidth: 0 }}>
              <Typography variant="body2" sx={{ fontWeight: 600, lineHeight: 1.2 }}>
                {value.iata}
              </Typography>
              <Typography
                variant="caption"
                sx={{
                  color: "text.secondary",
                  display: "block",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {value.name}
              </Typography>
            </Box>
            <IconButton
              size="small"
              color="primary"
              aria-label={t("changeAirport")}
              onClick={() => {
                setQuery("");
                setEditing(true);
              }}
            >
              <EditIcon fontSize="inline" />
            </IconButton>
          </Box>
        ) : (
          <Typography variant="body2" sx={{ color: "text.secondary", py: 0.75 }}>
            {t("noAirportNearby")}
          </Typography>
        )}
      </Box>
    </Box>
  );
}

/**
 * Flight directions surface. Resolves nearest airports for the directions
 * origin/destination, lets the user adjust airports, dates, passengers, cabin
 * and direct-only, pick a search engine, then opens a pre-filled search on that
 * engine. No live flight data is fetched.
 */
export function FlightPanel() {
  const t = useTranslations("directions");
  const locale = useLocale();
  const origin = useDirectionsStore((s) => s.waypoints[0]?.coords ?? null);
  const destination = useDirectionsStore((s) => s.waypoints.at(-1)?.coords ?? null);
  const cabinSelectId = useId();

  const [roundTrip, setRoundTrip] = useState(true);
  const [departDate, setDepartDate] = useState(() => ymd(addDays(new Date(), 7)));
  const [returnDate, setReturnDate] = useState(() => ymd(addDays(new Date(), 14)));
  const [adults, setAdults] = useState(1);
  const [children, setChildren] = useState(0);
  const [infants, setInfants] = useState(0);
  const [cabin, setCabin] = useState<CabinClass>("economy");
  const [directOnly, setDirectOnly] = useState(false);
  const [selectedProviderId, setProviderId] = useState<string | null>(null);

  const todayStr = useMemo(() => ymd(new Date()), []);

  const nearestFrom = useNearestAirports(origin);
  const nearestTo = useNearestAirports(destination);
  const providersQuery = useFlightProviders();
  const providers: FlightProviderInfo[] = providersQuery.data?.providers ?? [];
  const providerId = selectedProviderId ?? providersQuery.data?.defaultProvider ?? null;
  const provider = providers.find((p) => p.id === providerId);
  const caps = provider?.capabilities;
  const supports = (key: keyof NonNullable<typeof caps>) => !caps || caps[key];

  // Fields the selected provider's deep link can't encode, so they won't carry
  // over to the opened search. Collapse the three passenger counts into a single
  // "passengers" entry when none of them are supported (e.g. Kiwi, Skiplagged).
  const ignoredFields: string[] = [];
  if (caps) {
    if (!caps.adults && !caps.children && !caps.infants) {
      ignoredFields.push(t("passengers"));
    } else {
      if (!caps.adults) ignoredFields.push(t("adults"));
      if (!caps.children) ignoredFields.push(t("childrenPax"));
      if (!caps.infants) ignoredFields.push(t("infants"));
    }
    if (!caps.cabin) ignoredFields.push(t("cabin"));
    if (!caps.directOnly) ignoredFields.push(t("directOnly"));
  }

  // Each end shows the reader's pick for the current directions point, else the
  // nearest scheduled-service airport. A new point drops the earlier pick.
  const originKey = origin ? `${origin[0]},${origin[1]}` : "";
  const destKey = destination ? `${destination[0]},${destination[1]}` : "";
  const [fromChoice, setFromChoice] = useState<AirportChoice | null>(null);
  const [toChoice, setToChoice] = useState<AirportChoice | null>(null);
  const nearestFromHit = nearestFrom.data?.matches?.[0];
  const nearestToHit = nearestTo.data?.matches?.[0];
  const nearestFromAirport = useMemo(
    () => (nearestFromHit ? hitToEndpoint(nearestFromHit) : null),
    [nearestFromHit],
  );
  const nearestToAirport = useMemo(
    () => (nearestToHit ? hitToEndpoint(nearestToHit) : null),
    [nearestToHit],
  );
  const fromAirport = fromChoice?.pointKey === originKey ? fromChoice.airport : nearestFromAirport;
  const toAirport = toChoice?.pointKey === destKey ? toChoice.airport : nearestToAirport;
  const setFromAirport = (airport: FlightEndpoint | null) =>
    setFromChoice(airport ? { pointKey: originKey, airport } : null);
  const setToAirport = (airport: FlightEndpoint | null) =>
    setToChoice(airport ? { pointKey: destKey, airport } : null);

  const handleRoundTripChange = (next: boolean) => {
    setRoundTrip(next);
    if (next && returnDate < departDate) setReturnDate(departDate);
  };

  const handleDepartDateChange = (next: string) => {
    setDepartDate(next);
    if (roundTrip && returnDate < next) setReturnDate(next);
  };

  const departInput = useDateInput({
    value: departDate,
    min: todayStr,
    onAccept: handleDepartDateChange,
  });
  const returnInput = useDateInput({
    value: returnDate,
    min: departDate,
    onAccept: setReturnDate,
  });

  // Publish resolved airports to the map arc layer; clear on unmount.
  useFlightEndpointsSync(fromAirport, toAirport);

  const distanceKm = useMemo(() => {
    if (!fromAirport || !toAirport) return null;
    return haversineDistance(fromAirport.coordinates, toAirport.coordinates) / 1000;
  }, [fromAirport, toAirport]);
  const estMinutes = distanceKm !== null ? estimateFlightMinutes(distanceKm) : null;

  const canSearch =
    !!fromAirport && !!toAirport && !!providerId && fromAirport.iata !== toAirport.iata;

  const handleSearch = () => {
    if (!canSearch || !providerId || !fromAirport || !toAirport) return;
    const params: FlightSearchParams = {
      from: fromAirport.iata,
      to: toAirport.iata,
      departDate,
      returnDate: roundTrip ? returnDate : undefined,
      adults,
      children,
      infants,
      cabin,
      directOnly,
    };
    window.open(buildFlightOpenUrl(providerId, params), "_blank", "noopener,noreferrer");
  };

  if (!origin || !destination) {
    return (
      <Box sx={{ px: 2, py: 3, textAlign: "center" }}>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("chooseFlightPoints")}
        </Typography>
      </Box>
    );
  }

  return (
    <Box sx={{ px: 2, py: 1.5, display: "flex", flexDirection: "column", gap: 1.75 }}>
      <Typography variant="caption" sx={{ color: "text.secondary", lineHeight: 1.4 }}>
        {t("flightDisclaimer")}
      </Typography>

      {/* Airports */}
      <Box sx={{ display: "flex", flexDirection: "column", gap: 1.25 }}>
        <AirportField
          icon={<FlightTakeoffIcon fontSize="small" />}
          label={t("flightFrom")}
          value={fromAirport}
          loading={nearestFrom.isLoading && !fromAirport}
          onChange={setFromAirport}
          t={t}
        />
        <AirportField
          icon={<FlightTakeoffIcon fontSize="small" sx={{ transform: "scaleX(-1)" }} />}
          label={t("flightTo")}
          value={toAirport}
          loading={nearestTo.isLoading && !toAirport}
          onChange={setToAirport}
          t={t}
        />
      </Box>

      {estMinutes !== null && (
        <Typography variant="caption" sx={{ color: BRAND, fontWeight: 600 }}>
          {t("estFlightTime", { duration: formatDuration(estMinutes * 60, locale) })}
        </Typography>
      )}

      {/* Trip type */}
      <Box sx={{ display: "flex", gap: 0.5 }}>
        {(
          [
            ["roundTrip", true],
            ["oneWay", false],
          ] as const
        ).map(([key, val]) => (
          <FilterChip
            key={key}
            selected={roundTrip === val}
            onClick={() => handleRoundTripChange(val)}
            label={t(key)}
          />
        ))}
      </Box>

      {/* Dates */}
      <Box sx={{ display: "flex", gap: 1 }}>
        <Box sx={{ flex: 1, display: "flex", flexDirection: "column", gap: 0.5 }}>
          <SectionLabel>{t("departDate")}</SectionLabel>
          <Box
            component="input"
            type="date"
            aria-label={t("departDate")}
            {...departInput}
            sx={inputSx}
          />
        </Box>
        {roundTrip && (
          <Box sx={{ flex: 1, display: "flex", flexDirection: "column", gap: 0.5 }}>
            <SectionLabel>{t("returnDateLabel")}</SectionLabel>
            <Box
              component="input"
              type="date"
              aria-label={t("returnDateLabel")}
              {...returnInput}
              sx={inputSx}
            />
          </Box>
        )}
      </Box>

      {/* Passengers */}
      <Box sx={{ display: "flex", flexDirection: "column", gap: 0.75 }}>
        <SectionLabel>{t("passengers")}</SectionLabel>
        <Stepper
          max={9}
          label={t("adults")}
          value={adults}
          min={1}
          onChange={setAdults}
          dim={!supports("adults")}
        />
        <Stepper
          max={9}
          label={t("childrenPax")}
          value={children}
          min={0}
          onChange={setChildren}
          dim={!supports("children")}
        />
        <Stepper
          max={9}
          label={t("infants")}
          value={infants}
          min={0}
          onChange={setInfants}
          dim={!supports("infants")}
        />
      </Box>

      {/* Cabin */}
      <Box
        sx={{
          display: "flex",
          flexDirection: "column",
          gap: 0.5,
          opacity: supports("cabin") ? 1 : 0.5,
        }}
      >
        <SectionLabel>{t("cabin")}</SectionLabel>
        <Box
          component="select"
          id={cabinSelectId}
          aria-label={t("cabin")}
          value={cabin}
          onChange={(e: ChangeEvent<HTMLSelectElement>) => setCabin(e.target.value as CabinClass)}
          sx={inputSx}
        >
          {CABINS.map((c) => (
            <option key={c.value} value={c.value}>
              {t(c.labelKey)}
            </option>
          ))}
        </Box>
      </Box>

      {/* Direct only */}
      <FormControlLabel
        sx={{ opacity: supports("directOnly") ? 1 : 0.5 }}
        control={
          <Checkbox checked={directOnly} onChange={(_, checked) => setDirectOnly(checked)} />
        }
        label={<Typography variant="body2">{t("directOnly")}</Typography>}
      />

      {/* Provider selector */}
      <Box sx={{ display: "flex", flexDirection: "column", gap: 0.75 }}>
        <SectionLabel>{t("flightProvider")}</SectionLabel>
        <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
          {providers.map((p) => {
            const selected = p.id === providerId;
            return (
              <FilterChip
                key={p.id}
                selected={selected}
                onClick={() => setProviderId(p.id)}
                label={p.name}
              />
            );
          })}
        </Box>
        {ignoredFields.length > 0 && (
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {t("flightIgnores", {
              provider: provider?.name ?? "",
              fields: ignoredFields.join(", "),
            })}
          </Typography>
        )}
      </Box>

      {/* Search */}
      <Button
        variant="contained"
        fullWidth
        disabled={!canSearch}
        onClick={handleSearch}
        startIcon={<FlightTakeoffIcon />}
      >
        {t("searchFlights")}
      </Button>
    </Box>
  );
}
