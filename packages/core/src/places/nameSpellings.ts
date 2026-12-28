/** How else a letter or pair can be written in the European languages and in Vietnamese. */
const SPELLINGS: Readonly<Record<string, string>> = {
  a: "àáâãäåāăąạảấầẩẫậắằẳẵặ",
  c: "çćĉċč",
  d: "ďđ",
  e: "èéêëēĕėęěẹẻẽếềểễệ",
  g: "ĝğġģ",
  h: "ĥ",
  i: "ìíîïĩīĭįỉịıİ",
  j: "ĵ",
  k: "ķ",
  l: "ĺļľł",
  n: "ñńņň",
  o: "òóôõöōŏőơọỏốồổỗộớờởỡợø",
  r: "ŕŗř",
  s: "śŝşšș",
  t: "ţťț",
  u: "ùúûüũūŭůűųưụủứừửữự",
  w: "ŵ",
  y: "ýÿŷỳỵỷỹ",
  z: "źżž",
  ae: "æ",
  oe: "œ",
  ss: "ß",
  "'": "’",
};

const oneOf = (letter: string) => `[${letter}${SPELLINGS[letter]}]`;

/**
 * The pattern, to be matched regardless of case, for a name however its accents,
 * ligatures and apostrophes are written: "creperie" also finds "Crêperie", and
 * "Café" also "Cafe". Escape the name for the pattern before.
 */
export function anySpelling(escapedName: string): string {
  return escapedName
    .replace(/[a-z][\u0300-\u036f]+/gi, (letter) => letter.normalize("NFC"))
    .replace(/ss|ae|oe|./giu, (letters) => {
      const small = letters.toLowerCase();
      for (const [plain, others] of Object.entries(SPELLINGS)) {
        if (plain !== small && !others.includes(small) && !others.includes(letters)) continue;
        return plain.length === 1 ? oneOf(plain) : `(${[...plain].map(oneOf).join("")}|${others})`;
      }
      return letters;
    });
}
