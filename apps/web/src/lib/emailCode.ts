/**
 * An emailed code as it was typed or pasted. The mail shows the digits in
 * groups, so people may enter the gaps too.
 */
export const normalizeEmailCode = (entered: string) => entered.replace(/\s+/g, "");
