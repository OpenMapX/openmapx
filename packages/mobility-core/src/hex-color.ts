/**
 * Colours from feeds end up in style rules, where any other text could carry
 * further CSS. Nothing but hex digits passes here.
 */

/** A supplied colour as six hex digits without `#`; undefined when it is not one. */
export function hexColorDigits(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const digits = value.trim().replace(/^#/, "");
  if (/^[0-9a-f]{6}$/i.test(digits)) return digits;
  return /^[0-9a-f]{3}$/i.test(digits) ? digits.replace(/./g, "$&$&") : undefined;
}

/** A supplied colour as `#rrggbb`; undefined when it is not one. */
export function cssHexColor(value: unknown): string | undefined {
  const digits = hexColorDigits(value);
  return digits && `#${digits}`;
}
