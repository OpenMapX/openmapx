"use client";

import NavigationIcon from "@mui/icons-material/Navigation";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import { MOBILE_PROTOCOL_MAX, MOBILE_PROTOCOL_MIN } from "@openmapx/core/navigation";
import { useTranslations } from "next-intl";
import { type MouseEvent, type ReactNode, useContext, useMemo, useRef } from "react";
import { DetailChromeContext } from "@/components/panels/sheet/mobileSheetShared";
import { useMobileSheet, useSheetSentinel } from "@/components/panels/sheet/sheetState";
import { useDetailFooter } from "@/components/panels/useDetailChrome";
import { BRAND, transitionFor } from "@/integration-api/runtime/theme";
import { useMobileRuntimeContext } from "@/lib/mobile/MobileRuntimeProvider";
import type { StartFailure } from "@/lib/navigation/trip/useStartNavigation";

/**
 * The frame of one offered route, shared by the driving and transit lists: a
 * brand bar and a light brand tint mark the chosen one.
 */
export function routeCardFrameSx(active: boolean) {
  return {
    px: 2,
    py: 1.5,
    cursor: "pointer",
    borderLeft: active ? `4px solid ${BRAND}` : "4px solid transparent",
    bgcolor: active ? "color-mix(in srgb, var(--omx-brand) 5%, transparent)" : "transparent",
    "&:hover": {
      bgcolor: active ? "color-mix(in srgb, var(--omx-brand) 8%, transparent)" : "action.hover",
    },
    transition: transitionFor("background-color"),
  } as const;
}

/**
 * The keyboard and screen-reader way to choose a route card. The card's own
 * click handler is only a larger target for a pointer.
 */
export function RouteCardRadio({
  name,
  label,
  describedBy,
  checked,
  onSelect,
}: {
  /** Groups the offered routes, so the arrow keys move between them. */
  name: string;
  label: string;
  describedBy?: string;
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    <Box
      component="input"
      type="radio"
      name={name}
      aria-label={label}
      aria-describedby={describedBy}
      checked={checked}
      onChange={onSelect}
      onClick={() => {
        if (checked) onSelect();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") onSelect();
      }}
      sx={{ position: "absolute", opacity: 0, width: "1px", height: "1px", m: 0 }}
    />
  );
}

/** Primary Start button shared by route cards, summaries, and details views. */
export function RouteStartButton({
  onClick,
  disabled,
}: {
  onClick: (event: MouseEvent) => void;
  disabled?: boolean;
}) {
  const tNav = useTranslations("navigation");
  return (
    <Button
      size="small"
      variant="contained"
      startIcon={<NavigationIcon />}
      disabled={disabled}
      onClick={onClick}
    >
      {tNav("start")}
    </Button>
  );
}

/** Error feedback for ground and transit navigation. */
export function RouteStartError({ error }: { error: StartFailure | null | undefined }) {
  const tNav = useTranslations("navigation");
  const { handshake } = useMobileRuntimeContext();
  if (!error) return null;
  let message = tNav("startFailed");
  if (error === "incompatible") {
    if (handshake && handshake.maxProtocolVersion < MOBILE_PROTOCOL_MIN) {
      message = tNav("startUpdateApp");
    } else if (handshake && handshake.minProtocolVersion > MOBILE_PROTOCOL_MAX) {
      message = tNav("startUpdateServer");
    } else {
      message = tNav("startUpdateRequired");
    }
  }
  return (
    <Typography role="alert" component="p" variant="caption" sx={{ color: "error.main", mt: 0.5 }}>
      {message}
    </Typography>
  );
}

/**
 * Whether a pointer click inside a route card landed on an interactive control
 * or the action row itself (including a disabled MUI button, whose
 * `pointer-events: none` sends the event to the row wrapper).
 */
export function isInteractiveCardTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(target.closest("button, input, label, a, [role='button'], [data-route-actions]"))
  );
}

/**
 * Click handler for a route card, the larger pointer target for its own
 * control. A click on a control inside belongs to that control. The card's own
 * clicks end here: a collapsed phone sheet would take them for a tap on its
 * background and open up again.
 */
export function onRouteCardClick(onSelect: () => void) {
  return (event: MouseEvent) => {
    if (isInteractiveCardTarget(event.target)) return;
    event.stopPropagation();
    onSelect();
  };
}

function RouteActionButtons({
  onDetails,
  onStart,
  startDisabled,
}: {
  onDetails: () => void;
  onStart?: () => void;
  startDisabled?: boolean;
}) {
  const tc = useTranslations("common");
  // The card selects itself on click; its own buttons must not.
  const stop = (action: () => void) => (event: MouseEvent) => {
    event.stopPropagation();
    action();
  };
  return (
    <>
      <Button size="small" variant="tonal" onClick={stop(onDetails)}>
        {tc("details")}
      </Button>
      {onStart && <RouteStartButton disabled={startDisabled} onClick={stop(onStart)} />}
    </>
  );
}

/**
 * The chosen route's actions: Details, and Start where the mode can be navigated.
 *
 * In a phone's sheet the row sits below the stops, modes and options, under
 * the fold at the sheet's opening height. While it is not wholly on screen a
 * copy is docked at the sheet's visible bottom edge, as the place card docks
 * its actions, so Start never depends on knowing that the sheet can be dragged.
 */
export function RouteCardActions({
  onDetails,
  onStart,
  startDisabled,
  children,
}: {
  onDetails: () => void;
  /** Omitted for modes without turn-by-turn guidance. */
  onStart?: () => void;
  startDisabled?: boolean;
  /** Follows the buttons, e.g. a start error. */
  children?: ReactNode;
}) {
  const { inSheet, detent } = useMobileSheet();
  const chrome = useContext(DetailChromeContext);
  const { ref, passed } = useSheetSentinel({ whole: true });
  // A lowered sheet shows the map; the dock would cover what little it keeps.
  const docked = inSheet && chrome != null && onStart != null && detent !== "peek" && passed;
  // Read through a ref so the docked copy is rebuilt only when it changes, not
  // whenever the card hands in fresh handlers.
  const handlers = useRef({ onDetails, onStart });
  handlers.current = { onDetails, onStart };
  const dock = useMemo(
    () =>
      docked ? (
        <Box
          data-route-actions-docked=""
          sx={{ px: 2, py: 1, display: "flex", alignItems: "center", gap: 1 }}
        >
          <RouteActionButtons
            onDetails={() => handlers.current.onDetails()}
            onStart={() => handlers.current.onStart?.()}
            startDisabled={startDisabled}
          />
        </Box>
      ) : null,
    [docked, startDisabled],
  );
  useDetailFooter(dock);
  return (
    <Box
      ref={inSheet ? ref : undefined}
      data-route-actions=""
      sx={{ mt: 1, display: "flex", alignItems: "center", gap: 1 }}
    >
      <RouteActionButtons onDetails={onDetails} onStart={onStart} startDisabled={startDisabled} />
      {children}
    </Box>
  );
}
