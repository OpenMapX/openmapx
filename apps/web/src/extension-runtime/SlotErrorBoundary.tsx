"use client";

import { Component, type ReactNode } from "react";
import { clientLog } from "@/lib/clientLog";
import { removeIntegrationMapClickModes } from "./mapClickModeScope";
import type { SlotName } from "./slotContext";
import { recordSlotFailure } from "./slotFailures";

interface SlotErrorBoundaryProps {
  integrationId: string;
  slot: SlotName;
  /** The failure record's key: `slotKey(id, digest, slot)`. */
  failureKey: string;
  /** False once the registry moved past the digest this slot renders. */
  isCurrent: () => boolean;
  onFailed?: () => void;
  children: ReactNode;
}

interface SlotErrorBoundaryState {
  failed: boolean;
}

/**
 * One per slot instance, so a crashing or unloadable integration takes only
 * its own slot with it, never the map tree or the other slots. It catches a
 * throw while rendering, a rejected lazy import and a module without a
 * component for the slot.
 */
export class SlotErrorBoundary extends Component<SlotErrorBoundaryProps, SlotErrorBoundaryState> {
  override state: SlotErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): SlotErrorBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    const { integrationId, slot, failureKey, isCurrent, onFailed } = this.props;
    // Code from a superseded digest goes quietly: the next metadata refresh
    // brings the new digest, and with it a new key and a fresh mount.
    if (!isCurrent()) return;
    recordSlotFailure(failureKey);
    // A crashed integration must not keep the map's clicks.
    removeIntegrationMapClickModes(integrationId);
    clientLog.error(
      `[integration] ${integrationId} ${slot} failed and was removed for this session`,
      error,
    );
    onFailed?.();
  }

  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}
