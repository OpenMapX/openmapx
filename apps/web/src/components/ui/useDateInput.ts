import { type ChangeEvent, type FocusEvent, useState } from "react";

type DateElement = HTMLInputElement | HTMLTextAreaElement;

export interface DateInputOptions {
  /** The accepted date, `YYYY-MM-DD`, or "" when unset. */
  value: string;
  /** Earliest and latest acceptable dates, `YYYY-MM-DD`. */
  min?: string;
  max?: string;
  /** Receives each date within the bounds. */
  onAccept: (date: string) => void;
  /** Called when the whole field is emptied; without it the accepted date stays. */
  onClear?: () => void;
}

/** Whether no part of the date is filled in. A date with a part missing is also "", but bad input. */
function isCleared(input: DateElement): boolean {
  return !input.value && !input.validity.badInput;
}

/**
 * The props of a `type="date"` input that accepts only dates within its bounds.
 *
 * The browser reports every date a keyboard entry passes through: the 2nd on
 * the way to the 25th, the year 2 on the way to 2027, none at all while the day
 * is a lone zero. Correcting such a date in the field throws away what was typed
 * so far, so the field keeps it, and shows the accepted date again once it is left.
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
    onChange: (event: ChangeEvent<DateElement>) => {
      const next = event.target.value;
      setTyped(next);
      if (isCleared(event.target)) onClear?.();
      // A year is complete with four digits, and only then do dates sort as text.
      if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(next)) return;
      if ((!min || next >= min) && (!max || next <= max)) onAccept(next);
    },
    onBlur: (event: FocusEvent<DateElement>) => {
      // Removing the parts one by one changes the value only once, at the first.
      if (typed === "" && isCleared(event.target)) onClear?.();
      setTyped(null);
    },
  };
}
