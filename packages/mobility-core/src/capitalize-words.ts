/**
 * Capitalises the first letter of each word of a label, in any script.
 * `\b\w` knows only ASCII letters, so it takes the "p" of "crêpe" for a new
 * word, and it takes the "s" of "rider's" for one as well.
 */
export function capitalizeWords(text: string): string {
  return text.replace(
    /(^|[^\p{L}\p{M}\p{N}_'’])(\p{L})/gu,
    (_match, before: string, letter: string) => before + letter.toUpperCase(),
  );
}
