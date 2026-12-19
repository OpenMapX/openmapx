"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  createManagedAnimationFrame,
  createManagedTimeout,
  type ManagedAnimationFrame,
  type ManagedTimeout,
} from "@/lib/timers";

/**
 * Boolean flag that resets to `false` after `durationMs` and cleans up on unmount.
 * Use for transient UI feedback such as "Copied" confirmations.
 */
export function useTransientFlag(durationMs: number): [boolean, () => void, () => void] {
  const [active, setActive] = useState(false);
  const timerRef = useRef<ManagedTimeout | null>(null);
  if (timerRef.current === null) timerRef.current = createManagedTimeout();

  const clear = useCallback(() => {
    timerRef.current?.cancel();
    setActive(false);
  }, []);

  const trigger = useCallback(() => {
    setActive(true);
    timerRef.current?.schedule(() => setActive(false), durationMs);
  }, [durationMs]);

  useEffect(() => () => timerRef.current?.cancel(), []);

  return [active, trigger, clear];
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
 * Declarative `setTimeout` that always runs the latest callback and cancels on
 * unmount or when `delayMs` becomes `null`.
 */
export function useTimeout(callback: () => void, delayMs: number | null): void {
  const callbackRef = useRef(callback);
  callbackRef.current = callback;

  useEffect(() => {
    if (delayMs === null) return;
    const timer = createManagedTimeout();
    timer.schedule(() => callbackRef.current(), delayMs);
    return () => timer.cancel();
  }, [delayMs]);
}

/**
 * Declarative `setInterval` that always runs the latest callback and stops on
 * unmount or when `delayMs` becomes `null`.
 */
export function useInterval(callback: () => void, delayMs: number | null): void {
  const callbackRef = useRef(callback);
  callbackRef.current = callback;

  useEffect(() => {
    if (delayMs === null) return;
    const id = setInterval(() => callbackRef.current(), delayMs);
    return () => clearInterval(id);
  }, [delayMs]);
}

/**
 * Imperative single-slot timeout with automatic cancellation on unmount.
 */
export function useManagedTimeout(): ManagedTimeout {
  const ref = useRef<ManagedTimeout | null>(null);
  if (ref.current === null) ref.current = createManagedTimeout();
  useEffect(() => () => ref.current?.cancel(), []);
  return ref.current;
}

/**
 * Imperative single-slot `requestAnimationFrame` with automatic cancellation on unmount.
 */
export function useAnimationFrame(): ManagedAnimationFrame {
  const ref = useRef<ManagedAnimationFrame | null>(null);
  if (ref.current === null) ref.current = createManagedAnimationFrame();
  useEffect(() => () => ref.current?.cancel(), []);
  return ref.current;
}
