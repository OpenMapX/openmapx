"use client";

import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import CopyAllIcon from "@mui/icons-material/CopyAll";
import LocalParkingIcon from "@mui/icons-material/LocalParking";
import LocationOnIcon from "@mui/icons-material/LocationOn";
import MyLocationIcon from "@mui/icons-material/MyLocation";
import PinDropOutlinedIcon from "@mui/icons-material/PinDropOutlined";
import PlaceIcon from "@mui/icons-material/Place";
import SearchIcon from "@mui/icons-material/Search";
import ShareIcon from "@mui/icons-material/Share";
import StraightenIcon from "@mui/icons-material/Straighten";
import {
  Box,
  ButtonBase,
  ClickAwayListener,
  Divider,
  ListItemIcon,
  ListItemText,
  MenuItem,
  MenuList,
  Snackbar,
  Typography,
} from "@mui/material";
import {
  isLiveNavigationStatus,
  type Place,
  useCategorySearchStore,
  useMapClickStore,
  useNavigationStore,
  usePlaceStore,
  useReverseGeocoding,
  useSidebarStore,
} from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import { useLocale, useTranslations } from "next-intl";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSaveParking } from "@/components/panels/parking/useSaveParking";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import Popover from "@/components/ui/Popover";
import { useAnimationFrame } from "@/hooks/useTimers";
import { INTERACTIVE_LAYER_IDS } from "@/integration-api/map/interactiveLayers";
import { useMap } from "@/integration-api/map/MapContext";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import {
  measureFrom,
  openLocationDetails,
  routeFromOrTo,
  shareLocationLink,
} from "@/lib/locationActions";
import { cameFromTouch } from "@/lib/mapTouch";
import {
  describeMapLocation,
  formatMapCoordinates,
  locationCredits,
  type MapLocation,
  mapLocationCopyRows,
  mapLocationPlace,
} from "./mapLocation";
import { findStylePoiAtPoint, getStylePoiLayerIds } from "./mapStylePoiTarget";

interface MapContextTarget extends MapLocation {
  anchorPosition: { top: number; left: number };
}

type ActionId =
  | "from"
  | "to"
  | "coords"
  | "copy"
  | "details"
  | "nearby"
  | "measure"
  | "parking"
  | "share";
const ALL_ACTIONS: ActionId[] = [
  "from",
  "to",
  "coords",
  "copy",
  "details",
  "nearby",
  "measure",
  "parking",
  "share",
];

export function MapContextMenu(): React.ReactNode {
  const t = useTranslations("mapContextMenu");
  const tParking = useTranslations("parking");
  const locale = useLocale();
  const mapContext = useMap();
  const { mapRef } = mapContext;
  const { saveAt } = useSaveParking();
  const [target, setTarget] = useState<MapContextTarget | null>(null);
  const [activeAction, setActiveAction] = useState<ActionId>("from");
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyOpensLeft, setCopyOpensLeft] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const targetRef = useRef<MapContextTarget | null>(null);
  const mountedRef = useRef(true);
  const targetGenerationRef = useRef(0);
  const actionGenerationRef = useRef(0);
  const menuFocusFrame = useAnimationFrame();
  const restoreFocusFrame = useAnimationFrame();
  const actionRefs = useRef<Record<ActionId, HTMLElement | null>>({
    from: null,
    to: null,
    coords: null,
    copy: null,
    details: null,
    nearby: null,
    measure: null,
    parking: null,
    share: null,
  });
  const copyRowRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      targetGenerationRef.current += 1;
      actionGenerationRef.current += 1;
    };
  }, []);

  const coordinates = target?.coordinates ?? null;
  const { data: reverseGeo } = useReverseGeocoding(coordinates, locale);
  const text = target ? describeMapLocation(target, reverseGeo) : null;
  const title = text?.title ?? "";
  const address = text?.address ?? "";
  const actionLabel = text?.routeLabel ?? "";
  const showCoordinates = target !== null && title !== formatMapCoordinates(target.coordinates);

  const place = useMemo<Place | null>(
    () => (target ? mapLocationPlace(target, reverseGeo) : null),
    [reverseGeo, target],
  );

  const restoreCanvasFocus = useCallback(() => {
    restoreFocusFrame.schedule(() => {
      mapRef.current?.getCanvas().focus();
    });
  }, [mapRef, restoreFocusFrame]);

  const closeMenu = useCallback(() => {
    targetGenerationRef.current += 1;
    actionGenerationRef.current += 1;
    targetRef.current = null;
    setCopyOpen(false);
    setTarget(null);
    restoreCanvasFocus();
  }, [restoreCanvasFocus]);

  useEffect(() => {
    if (!target) return;
    setActiveAction("from");
    menuFocusFrame.schedule(() => {
      actionRefs.current.from?.focus();
    });
    return () => {
      menuFocusFrame.cancel();
    };
  }, [target, menuFocusFrame]);

  useMapStyleEffect(mapContext, (map) => {
    if (targetRef.current) {
      closeMenu();
    } else {
      setCopyOpen(false);
      setTarget(null);
      targetGenerationRef.current += 1;
      actionGenerationRef.current += 1;
    }

    const captureTarget = (
      targetCoordinates: [number, number],
      point: maplibregl.PointLike,
      anchorPosition: { top: number; left: number },
    ) => {
      const poiLayerIds = getStylePoiLayerIds(map);
      const poi = findStylePoiAtPoint(map, point, poiLayerIds, INTERACTIVE_LAYER_IDS);
      const nextTarget = { coordinates: targetCoordinates, anchorPosition, poi };
      targetGenerationRef.current += 1;
      actionGenerationRef.current += 1;
      setCopyOpen(false);
      useMapClickStore.getState().setClickedLngLat(null);
      targetRef.current = nextTarget;
      setTarget(nextTarget);
    };

    const onContextMenu = (event: maplibregl.MapMouseEvent) => {
      const originalEvent = event.originalEvent as MouseEvent & { pointerType?: string };
      if (isLiveNavigationStatus(useNavigationStore.getState().status)) {
        originalEvent.preventDefault();
        return;
      }
      // Touch never opens this menu: a long-press drops the pin, whose card
      // carries these actions (MapClickHandler). That includes the contextmenu
      // MapLibre makes up for a held finger, which would otherwise open the
      // menu under it only for the click-away listener to close it on the lift.
      if (cameFromTouch(originalEvent)) return;
      originalEvent.preventDefault();
      captureTarget([event.lngLat.lng, event.lngLat.lat], event.point, {
        top: originalEvent.clientY,
        left: originalEvent.clientX,
      });
    };

    const onCanvasKeyDown = (event: KeyboardEvent) => {
      const isContextKey = event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
      if (!isContextKey) return;
      if (isLiveNavigationStatus(useNavigationStore.getState().status)) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      const center = map.getCenter();
      const point = map.project(center);
      const rect = map.getCanvas().getBoundingClientRect();
      captureTarget([center.lng, center.lat], point, {
        top: rect.top + point.y,
        left: rect.left + point.x,
      });
    };

    const onMoveStart = () => {
      if (targetRef.current) closeMenu();
    };
    const canvas = map.getCanvas();
    map.on("contextmenu", onContextMenu);
    map.on("movestart", onMoveStart);
    canvas.addEventListener("keydown", onCanvasKeyDown);
    return () => {
      map.off("contextmenu", onContextMenu);
      map.off("movestart", onMoveStart);
      canvas.removeEventListener("keydown", onCanvasKeyDown);
      menuFocusFrame.cancel();
      restoreFocusFrame.cancel();
    };
  });

  const focusAction = (action: ActionId) => {
    setActiveAction(action);
    actionRefs.current[action]?.focus();
  };

  const openCopyMenu = () => {
    const rect = copyRowRef.current?.getBoundingClientRect();
    const openLeft = rect ? rect.right + 240 + 8 > window.innerWidth : false;
    setCopyOpensLeft(openLeft);
    setCopyOpen(true);
  };

  const handleTopLevelKeyDown = (event: ReactKeyboardEvent) => {
    if (copyOpen) return;
    const current = activeAction;
    if (event.key === "Escape") {
      event.preventDefault();
      closeMenu();
      return;
    }
    if (event.key === "ArrowRight" && current === "copy") {
      event.preventDefault();
      openCopyMenu();
      return;
    }
    if (
      (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
      (current === "from" || current === "to")
    ) {
      event.preventDefault();
      focusAction(current === "from" ? "to" : "from");
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      // Arrow keys skip a row that isn't shown.
      const order = showCoordinates ? ALL_ACTIONS : ALL_ACTIONS.filter((a) => a !== "coords");
      const index = order.indexOf(current);
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = order[(index + delta + order.length) % order.length];
      if (next) focusAction(next);
    }
  };

  const chooseRouteEndpoint = (endpoint: "origin" | "destination") => {
    if (!target) return;
    routeFromOrTo(endpoint, target.coordinates, actionLabel, place);
    closeMenu();
  };

  const openPlaceDetails = () => {
    if (!place) return;
    openLocationDetails(place);
    closeMenu();
  };

  // Explore around the spot, as a place's own Nearby action does.
  const searchNearby = () => {
    if (!place) return;
    usePlaceStore.getState().setSelectedPlace(null);
    useSidebarStore.getState().closeDetail();
    useCategorySearchStore.getState().openExploreBox(place);
    closeMenu();
  };

  const measureFromHere = () => {
    if (!target) return;
    measureFrom(target.coordinates);
    closeMenu();
  };

  const saveParkingHere = async () => {
    if (!target) return;
    const outcome = await saveAt(target.coordinates, { address: reverseGeo?.address ?? null });
    closeMenu();
    setFeedback(outcome === "saved" ? tParking("savedToast") : tParking("locationUnavailable"));
  };

  const copyRows = useMemo(
    () =>
      target
        ? mapLocationCopyRows(target, reverseGeo, {
            coordinates: t("coordinates"),
            name: t("name"),
            address: t("address"),
          })
        : [],
    [reverseGeo, t, target],
  );

  const copyValue = async (value: string) => {
    const targetGeneration = targetGenerationRef.current;
    const actionGeneration = ++actionGenerationRef.current;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(value);
      if (
        !mountedRef.current ||
        targetGeneration !== targetGenerationRef.current ||
        actionGeneration !== actionGenerationRef.current
      ) {
        return;
      }
      closeMenu();
      setFeedback(t("copied"));
    } catch {
      if (
        !mountedRef.current ||
        targetGeneration !== targetGenerationRef.current ||
        actionGeneration !== actionGenerationRef.current
      ) {
        return;
      }
      setFeedback(t("copyFailed"));
    }
  };

  const shareLocation = async () => {
    if (!place) return;
    const targetGeneration = targetGenerationRef.current;
    const actionGeneration = ++actionGenerationRef.current;
    const result = await shareLocationLink(place);
    if (
      !mountedRef.current ||
      targetGeneration !== targetGenerationRef.current ||
      actionGeneration !== actionGenerationRef.current
    ) {
      return;
    }
    if (result === "unavailable") {
      setFeedback(t("shareFailed"));
      return;
    }
    closeMenu();
    if (result === "copied") setFeedback(t("linkCopied"));
  };

  const setActionRef = (action: ActionId) => (node: HTMLElement | null) => {
    actionRefs.current[action] = node;
    if (action === "copy") copyRowRef.current = node;
  };
  const commonActionProps = (action: ActionId) => ({
    role: "menuitem",
    tabIndex: activeAction === action ? 0 : -1,
    ref: setActionRef(action),
    onFocus: () => {
      menuFocusFrame.cancel();
      setActiveAction(action);
    },
  });

  return (
    <>
      <ClickAwayListener onClickAway={() => target && closeMenu()}>
        <Box component="span" sx={{ display: "contents" }}>
          <Popover
            open={target !== null}
            disableAutoFocus
            disableEnforceFocus
            disableRestoreFocus
            hideBackdrop
            anchorReference="anchorPosition"
            anchorPosition={target?.anchorPosition}
            marginThreshold={8}
            onClose={closeMenu}
            onKeyDown={handleTopLevelKeyDown}
            slotProps={{
              root: { sx: { pointerEvents: "none" } },
              paper: {
                sx: {
                  width: 304,
                  maxWidth: "calc(100vw - 16px)",
                  borderRadius: "12px",
                  overflow: "visible",
                  pointerEvents: "auto",
                },
              },
            }}
          >
            {target && (
              <Box sx={{ py: 1 }}>
                <Box sx={{ px: 2, py: 1 }}>
                  <Typography
                    variant="subtitle1"
                    sx={{
                      fontWeight: 700,
                      display: "-webkit-box",
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: "vertical",
                      overflow: "hidden",
                    }}
                  >
                    {title}
                  </Typography>
                  {address !== title && (
                    <Typography
                      variant="body2"
                      sx={{
                        color: "text.secondary",
                        display: "-webkit-box",
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: "vertical",
                        overflow: "hidden",
                      }}
                    >
                      {address}
                    </Typography>
                  )}
                </Box>
                <AttributionStrip
                  inset
                  attributions={locationCredits(target?.poi ?? null, reverseGeo, [
                    "title",
                    "address",
                  ])}
                />
                <Box role="menu" aria-label={t("ariaLabel", { location: title })}>
                  <Box
                    sx={{
                      display: "grid",
                      gridTemplateColumns: "1fr 1fr",
                      gap: 1,
                      px: 1.5,
                      pb: 1.5,
                    }}
                  >
                    <ButtonBase
                      {...commonActionProps("from")}
                      autoFocus
                      aria-label={t("fromHere")}
                      onClick={() => chooseRouteEndpoint("origin")}
                      sx={(theme) => ({
                        minHeight: 44,
                        borderRadius: 999,
                        bgcolor: "action.hover",
                        gap: 1,
                        px: 1.5,
                        "&.Mui-focusVisible": {
                          outline: `2px solid ${theme.palette.primary.main}`,
                          outlineOffset: 2,
                        },
                      })}
                    >
                      <MyLocationIcon fontSize="small" />
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                        {t("fromHere")}
                      </Typography>
                    </ButtonBase>
                    <ButtonBase
                      {...commonActionProps("to")}
                      aria-label={t("toHere")}
                      onClick={() => chooseRouteEndpoint("destination")}
                      sx={(theme) => ({
                        minHeight: 44,
                        borderRadius: 999,
                        bgcolor: "primary.main",
                        color: "primary.contrastText",
                        gap: 1,
                        px: 1.5,
                        "&.Mui-focusVisible": {
                          outline: `2px solid ${theme.palette.primary.main}`,
                          outlineOffset: 2,
                        },
                      })}
                    >
                      <LocationOnIcon fontSize="small" />
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                        {t("toHere")}
                      </Typography>
                    </ButtonBase>
                  </Box>
                  <Divider />
                  <MenuList component="div" role="presentation" disablePadding>
                    {/* The coordinates, copied in one tap; the most asked-for value.
                      An unnamed spot already shows them as its title. */}
                    {showCoordinates && (
                      <MenuItem
                        {...commonActionProps("coords")}
                        aria-label={`${t("copyCoordinates")}: ${formatMapCoordinates(target.coordinates)}`}
                        onClick={() => void copyValue(formatMapCoordinates(target.coordinates))}
                        sx={{ minHeight: "44px !important" }}
                      >
                        <ListItemIcon>
                          <PinDropOutlinedIcon fontSize="small" />
                        </ListItemIcon>
                        <ListItemText
                          slotProps={{ primary: { sx: { fontVariantNumeric: "tabular-nums" } } }}
                        >
                          {formatMapCoordinates(target.coordinates)}
                        </ListItemText>
                        <ContentCopyIcon fontSize="small" sx={{ color: "text.secondary" }} />
                      </MenuItem>
                    )}
                    <MenuItem
                      {...commonActionProps("copy")}
                      aria-haspopup="menu"
                      aria-expanded={copyOpen}
                      onClick={openCopyMenu}
                      onMouseEnter={openCopyMenu}
                      sx={{ minHeight: "44px !important" }}
                    >
                      <ListItemIcon>
                        <CopyAllIcon fontSize="small" />
                      </ListItemIcon>
                      <ListItemText>{t("copyLocation")}</ListItemText>
                      <ChevronRightIcon fontSize="small" />
                    </MenuItem>
                    <MenuItem
                      {...commonActionProps("details")}
                      onClick={openPlaceDetails}
                      sx={{ minHeight: "44px !important" }}
                    >
                      <ListItemIcon>
                        <PlaceIcon fontSize="small" />
                      </ListItemIcon>
                      <ListItemText>{t("openPlaceDetails")}</ListItemText>
                    </MenuItem>
                    <MenuItem
                      {...commonActionProps("nearby")}
                      onClick={searchNearby}
                      sx={{ minHeight: "44px !important" }}
                    >
                      <ListItemIcon>
                        <SearchIcon fontSize="small" />
                      </ListItemIcon>
                      <ListItemText>{t("searchNearby")}</ListItemText>
                    </MenuItem>
                    <MenuItem
                      {...commonActionProps("measure")}
                      onClick={measureFromHere}
                      sx={{ minHeight: "44px !important" }}
                    >
                      <ListItemIcon>
                        <StraightenIcon fontSize="small" />
                      </ListItemIcon>
                      <ListItemText>{t("measureDistance")}</ListItemText>
                    </MenuItem>
                    <MenuItem
                      {...commonActionProps("parking")}
                      onClick={() => void saveParkingHere()}
                      sx={{ minHeight: "44px !important" }}
                    >
                      <ListItemIcon>
                        <LocalParkingIcon fontSize="small" />
                      </ListItemIcon>
                      <ListItemText>{tParking("saveHere")}</ListItemText>
                    </MenuItem>
                    <MenuItem
                      {...commonActionProps("share")}
                      onClick={() => void shareLocation()}
                      sx={{ minHeight: "44px !important" }}
                    >
                      <ListItemIcon>
                        <ShareIcon fontSize="small" />
                      </ListItemIcon>
                      <ListItemText>{t("shareLocation")}</ListItemText>
                    </MenuItem>
                  </MenuList>
                </Box>
              </Box>
            )}
          </Popover>
          <Popover
            anchorEl={copyRowRef.current}
            open={copyOpen}
            onClose={() => {
              setCopyOpen(false);
              focusAction("copy");
            }}
            disableEnforceFocus
            disableRestoreFocus
            hideBackdrop
            anchorOrigin={{ vertical: "top", horizontal: copyOpensLeft ? "left" : "right" }}
            transformOrigin={{ vertical: "top", horizontal: copyOpensLeft ? "right" : "left" }}
            slotProps={{
              root: { sx: { pointerEvents: "none" } },
              paper: {
                sx: {
                  minWidth: 240,
                  maxWidth: "calc(100vw - 16px)",
                  pointerEvents: "auto",
                },
              },
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft" || event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setCopyOpen(false);
                focusAction("copy");
              }
            }}
          >
            <MenuList autoFocusItem={copyOpen} variant="menu">
              {copyRows.map((row) => (
                <MenuItem
                  key={row.value}
                  onClick={() => void copyValue(row.value)}
                  sx={{ minHeight: "44px !important" }}
                >
                  <ListItemText primary={row.label} secondary={row.value} />
                </MenuItem>
              ))}
            </MenuList>
            <AttributionStrip
              inset
              attributions={locationCredits(target?.poi ?? null, reverseGeo, ["name", "address"])}
            />
          </Popover>
        </Box>
      </ClickAwayListener>
      <Snackbar
        open={feedback !== null}
        message={feedback}
        autoHideDuration={3000}
        onClose={() => setFeedback(null)}
      />
    </>
  );
}
