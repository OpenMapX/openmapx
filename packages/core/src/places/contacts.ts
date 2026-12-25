import { toHttpUrl } from "../http/httpUrl";
import type { CategoryPlace } from "../types/category";

/** The values of contact tags: OpenStreetMap writes a semicolon between several in one. */
export function contactValues(...tags: (string | undefined)[]): string[] {
  // Numbers and addresses copied from a website can bring invisible marks along.
  const values = tags.flatMap((tag) => (tag ?? "").replace(/\p{Cf}/gu, "").split(";"));
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

/** The link that dials a number, without the zero that "+49 (0)30 1234" only has at home. */
export function phoneHref(number: string): string {
  const dialed = /^(?:\+|00)/.test(number) ? number.replace("(0)", "") : number;
  return `tel:${dialed.replace(/\s*(?:x|ext\.?)\s*\d+$/i, "").replace(/[\s()./-]/g, "")}`;
}

/** The address of a website, which some tags give without "https://"; a word such as "no" is none. */
function websiteUrl(value: string): string | undefined {
  const url = toHttpUrl(value);
  if (!url || !new URL(url).hostname.includes(".")) return undefined;
  // As mapped, since the parsed address writes "münchen.de" as "xn--mnchen-3ya.de".
  return /^https?:\/\//i.test(value) ? value : `https://${value.replace(/^\/\//, "")}`;
}

/** The phone numbers and the website of a place mapped in OpenStreetMap. */
export function contactsFromOsmTags(
  tags: Readonly<Record<string, string | undefined>>,
): Pick<CategoryPlace, "phone" | "website"> {
  const numbers = contactValues(
    tags.phone,
    tags["contact:phone"],
    tags["contact:mobile"],
    tags.mobile,
  );
  // One number can stand in two tags, written differently.
  const digits = numbers.map((number) => number.replace(/\D/g, ""));
  const distinct = numbers.filter((_, index) => digits.indexOf(digits[index] ?? "") === index);
  return {
    phone: distinct.join("; ") || undefined,
    website: contactValues(tags.website, tags["contact:website"])
      .map(websiteUrl)
      .find((url) => url !== undefined),
  };
}
