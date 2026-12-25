import { CATEGORY_FACETS, type TagPredicate, type TimeConstraint } from "@openmapx/core";

/*
 * What a search says beside the kind of place, in English and German. The
 * patterns match text as `normalizeSearchTerm` leaves it: lower case, without
 * accents and punctuation ("geöffnet" is "geoffnet", "Wi-Fi" is "wi fi").
 */

/** A German adjective with its endings: "barrierefreie", "barrierefreies". */
const adjective = (stems: string) => `(?:${stems})(?:e[rsmn]?)?`;

/** What people are after, by the category that has it. */
export const WANTED: Readonly<Record<string, string>> = {
  food: "restaurants",
  "something to eat": "restaurants",
  lunch: "restaurants",
  dinner: "restaurants",
  mittagessen: "restaurants",
  abendessen: "restaurants",
  beer: "bars",
  bier: "bars",
  wine: "bars",
  wein: "bars",
  drinks: "bars",
  cocktails: "bars",
  espresso: "cafes",
  room: "hotels",
  zimmer: "hotels",
  groceries: "supermarkets",
  lebensmittel: "supermarkets",
  cash: "atms",
  bargeld: "atms",
  petrol: "fuel",
  gasoline: "fuel",
  diesel: "fuel",
  benzin: "fuel",
};

/** What links a condition to the words around it: "with", "das ... ist". */
const BEFORE =
  "(?:with|and|that|which|who|is|are|has|a|an|the|for|mit|und|der|die|das|dem|den|einen?|eine[rsm]?|fur)";
const AFTER = "(?:is|ist|sind|hat|haben)";

function condition(words: string): RegExp {
  return new RegExp(`(?:^| )(?:${BEFORE} )*(?<what>${words})(?: ${AFTER})?(?= |$)`, "du");
}

/** Said before what is searched, or after it, without meaning anything for the search. */
export const REQUEST = [
  "^(?<what>(?:please |bitte )?(?:show me|find(?: me)?|search(?: for)?|(?:i am |i m )?looking for|i (?:need|want)|where (?:is|are|can i find)|(?:is|are) there|zeige?(?: mir)?|finde|(?:ich )?suche(?: nach)?|ich (?:brauche|mochte|will)|wo (?:ist|sind|finde ich|gibt es)|gibt es))(?= )",
  "^(?<what>an?|any|some|all|einen?|eine[rsm]?|alle)(?= )",
  " (?<what>please|bitte)$",
].map((source) => new RegExp(source, "du"));

const OPEN = `(?:open|offen|${adjective("geoffnet|besetzt")})`;
const ALWAYS =
  "(?:24 ?(?:h|hours?|std|stunden)|24 7|(?:round|around) the clock|all night|rund um die uhr)";
const DAYS = {
  Monday: "monday|montag",
  Tuesday: "tuesday|dienstag",
  Wednesday: "wednesday|mittwoch",
  Thursday: "thursday|donnerstag",
  Friday: "friday|freitag",
  Saturday: "saturday|samstag|sonnabend",
  Sunday: "sunday|sonntag",
};

export const HOURS: readonly (readonly [RegExp, TimeConstraint])[] = [
  [condition(`(?:${OPEN} )?${ALWAYS}(?: ${OPEN})?`), { type: "open_24h" }],
  [
    condition(`${OPEN} (?:right )?now|currently open|(?:jetzt|gerade) (?:noch )?(?:${OPEN}|auf)`),
    { type: "open_now" },
  ],
  ...Object.entries(DAYS).map(
    ([day, names]) =>
      [
        condition(`(?:${OPEN} )?(?:on |am )?(?:${names})s?(?: ${OPEN})?`),
        // Noon stands for a day without a time.
        { type: "open_at", day, time: "12:00" },
      ] as const,
  ),
];
/** "Open" on its own, once nothing around it says when. */
export const OPEN_NOW = condition(OPEN);

const CLOCK_TIME =
  "(?:at|until|till|after|before|from|um|bis|nach|vor|ab) \\d{1,2}(?: \\d{2}(?: ?(?:am|pm|uhr))?| ?(?:am|pm|uhr|o clock))";
/** Times no filter covers. The search names them instead of dropping them. */
export const UNCHECKED_TIME = condition(
  `(?:${OPEN} )?(?:${CLOCK_TIME}|late|early|today|tonight|this (?:morning|afternoon|evening)|heute(?: (?:fruh|mittag|nachmittag|abend|nacht))?|${adjective("lange?|spat|fruh")})(?: ${OPEN})?`,
);
/** Qualities no filter covers. */
export const UNCHECKED_QUALITY = condition(
  `cheap|affordable|outdoors?|im freien|drau(?:ß|ss)en|good|nice|quiet|co[sz]y|romantic|popular|modern|small|big|(?:family|kid|child) friendly|beautiful|${adjective(
    "gunstig|billig|preiswert|gut|nett|schon|ruhig|gemutlich|romantisch|beliebt|modern|klein|gro(?:ß|ss)|familienfreundlich|kinderfreundlich",
  )}|for \\d+(?: people)?|fur \\d+(?: personen)?`,
);
/** "Campsite with a lake": what a place should have, up to the words that say where. */
export const UNCHECKED_EXTRA =
  /(?:^| )(?:with|mit) (?:an? |eine[mrn]? )?(?<what>.+?)(?= (?:in|near|around|close|nahe|bei|um)(?: |$)|$)/du;

export const NEAREST = condition(
  `closest to me|nearest|closest|next(?! to )|${adjective("nachst|nachstgelegen")}`,
);
export const BEST = condition(`(?:best|top)(?: rated)?|${adjective("best|bestbewertet")}`);

const FREE = adjective("kostenlos|kostenfrei");
/** Words for the filters of the result list, by the ID of the filter. */
const FACET_WORDS: Readonly<Record<string, string>> = {
  wheelchairAccessible: `(?:wheelchair|step free)(?: (?:accessible|access|friendly))?|accessible|${adjective("barrierefrei|rollstuhlgerecht")}(?: zugang)?`,
  // An outdoor market or pool has no seats to filter by.
  outdoorSeating:
    "outdoor(?: seating|(?= (?:bars?|cafes?|pubs?|restaurants?)))|(?:outside seating|seating outside)|terrace|patio|terrasse|au(?:ß|ss)enplatzen?|sitzplatzen? (?:im freien|drau(?:ß|ss)en)",
  takeaway: "take ?(?:away|out)|to go|zum mitnehmen",
  delivery: "delivery|lieferung|lieferservice",
  wifi: `(?:free |${FREE} )?(?:wi ?fi|wlan|internet(?! cafe))(?: access)?`,
  vegetarian: `vegetarian friendly|${adjective("vegetarian|vegetarisch")}`,
  vegan: `vegan friendly|${adjective("vegan")}`,
  halal: "halal",
  kosher: adjective("kosher|koscher"),
  glutenFree: `gluten free|${adjective("glutenfrei")}`,
};

export const ATTRIBUTES: readonly (readonly [RegExp, TagPredicate])[] = [
  ...CATEGORY_FACETS.flatMap(({ id, tag, matchValues }) => {
    const words = FACET_WORDS[id];
    return words && matchValues
      ? [[condition(words), { key: tag, op: "~", value: matchValues.join("|") }] as const]
      : [];
  }),
  [
    condition(`dogs? (?:friendly|allowed)|hunde erlaubt|${adjective("hundefreundlich")}`),
    { key: "dog", op: "~", value: "yes|leashed" },
  ],
  [
    condition("emergency (?:department|room|ward)|notaufnahmen?"),
    { key: "emergency", op: "=", value: "yes" },
  ],
  // Without "with" these are what is searched.
  [condition("(?:with|mit) (?:toilets?|toiletten?|wc)"), { key: "toilets", op: "=", value: "yes" }],
  [condition("(?:with|mit) (?:showers?|duschen?)"), { key: "shower", op: "=", value: "yes" }],
  [
    condition(`free(?: (?:entry|admission))?|${FREE}(?: eintritt)?`),
    { key: "fee", op: "=", value: "no" },
  ],
];
