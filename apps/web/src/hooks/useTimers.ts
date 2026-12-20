"use client";

import { useCallback, useEffect, useEffectEvent, useState } from "react";
import {
  createManagedAnimationFrame,
  createManagedTimeout,
  type ManagedAnimationFrame,
  type ManagedTimeout,
} from "@/lib/timers";

/**
 * Boolean flag that resets to `false` after `durationMs` and cleans up on unmount.
 * Use for transient UI feedback such as "Copied" confirmations.
 *
 * When `options.enabled` becomes `false`, the visible flag clears immediately
 * and the underlying timer cancels once that render commits (so suspended or
 * abandoned renders never cancel an active timer).
 */
export function useTransientFlag(
  durationMs: number,
  options?: { enabled?: boolean },
): [boolean, () => void, () => void] {
  const enabled = options?.enabled ?? true;
  const [active, setActive] = useState(false);
  const [timer] = useState(createManagedTimeout);

  const clear = useCallback(() => {
    timer.cancel();
    setActive(false);
  }, [timer]);

  const trigger = useCallback(() => {
    setActive(true);
    timer.schedule(() => setActive(false), durationMs);
  }, [timer, durationMs]);

  useEffect(() => {
    if (!enabled) {
      timer.cancel();
      setActive(false);
    }
  }, [enabled, timer]);

  useEffect(() => () => timer.cancel(), [timer]);

  return [enabled && active, trigger, clear];
}

/**
 * Debounce a rapidly changing value by `delayMs`.
 */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const timer = createManagedTimeout();
    timer.schedule(() => setDebounced(value), delayMs);
    return () => timer.cancel();
  }, [value, delayMs]);

  return debounced;
}

/**
 * Declarative `setTimeout` that always runs the latest committed callback and
 * cancels on unmount or when `delayMs` becomes `null`.
 */
export function useTimeout(callback: () => void, delayMs: number | null): void {
  const onTimeout = useEffectEvent(callback);

  useEffect(() => {
    if (delayMs === null) return;
    const timer = createManagedTimeout();
    timer.schedule(() => onTimeout(), delayMs);
    return () => timer.cancel();
  }, [delayMs]);
}

/**
 * Declarative `setInterval` that always runs the latest committed callback and
 * stops on unmount or when `delayMs` becomes `null`.
 */
export function useInterval(callback: () => void, delayMs: number | null): void {
  const onTick = useEffectEvent(callback);

  useEffect(() => {
    if (delayMs === null) return;
    const id = setInterval(() => onTick(), delayMs);
    return () => clearInterval(id);
  }, [delayMs]);
}

/**
 * Imperative single-slot timeout with automatic cancellation on unmount.
 */
export function useManagedTimeout(): ManagedTimeout {
  const [timer] = useState(createManagedTimeout);
  useEffect(() => () => timer.cancel(), [timer]);
  return timer;
}

/**
 * Imperative single-slot `requestAnimationFrame` with automatic cancellation on unmount.
 */
export function useAnimationFrame(): ManagedAnimationFrame {
  const [frame] = useState(createManagedAnimationFrame);
  useEffect(() => () => frame.cancel(), [frame]);
  return frame;
}
