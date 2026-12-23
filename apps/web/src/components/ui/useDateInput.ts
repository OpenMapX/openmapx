import { type ChangeEvent, useState } from "react";

export interface DateInputOptions {
  /** The accepted date, `YYYY-MM-DD`, or "" when unset. */
  value: string;
  /** Earliest and latest acceptable dates, `YYYY-MM-DD`. */
  min?: string;
  max?: string;
  /** Receives each date within the bounds. */
  onAccept: (date: string) => void;
  /** Called when the field is emptied; without it the accepted date stays. */
  onClear?: () => void;
}

/**
 * The props of a `type="date"` input that accepts only dates within its bounds.
 *
 * The browser reports every date a keyboard entry passes through: the 2nd on
 * the way to the 25th, the year 2 on the way to 2027. Correcting such a date in
 * the field throws away what was typed so far, so the field keeps it, and shows
 * the accepted date again once it is left.
 */
export function useDateInput({ value, min, max, onAccept, onClear }: DateInputOptions) {
  const [typed, setTyped] = useState<string | null>(null);
  const [prevValue, setPrevValue] = useState(value);
  if (prevValue !== value) {
    setPrevValue(value);
    setTyped(null);
  }
  return {
    value: typed ?? value,
    min,
    max,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const next = event.target.value;
      setTyped(next);
      if (!next) onClear?.();
      // Calendar dates sort as text while their years have four digits.
      if (!/^\d{4}-\d{2}-\d{2}$/.test(next)) return;
      if ((!min || next >= min) && (!max || next <= max)) onAccept(next);
    },
    onBlur: () => setTyped(null),
  };
}
