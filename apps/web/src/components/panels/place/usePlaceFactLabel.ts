import { useTranslations } from "next-intl";

/** Message keys for the English labels the Wikidata facts arrive with. */
const FACT_KEYS = {
  Founded: "founded",
  Dissolved: "dissolved",
  Opened: "opened",
  Population: "population",
  Capacity: "capacity",
  Employees: "employees",
  "Students enrolled": "students",
  Beds: "beds",
  Area: "area",
  Elevation: "elevation",
  Height: "height",
  Length: "length",
  Architect: "architect",
  Founder: "founder",
  "Architectural style": "architecturalStyle",
  "Heritage designation": "heritageDesignation",
  "Named after": "namedAfter",
  Occupant: "occupant",
} as const;

const isKnown = (label: string): label is keyof typeof FACT_KEYS => Object.hasOwn(FACT_KEYS, label);

/** The label of a place fact in the app's language; another source's label stays as it is. */
export function usePlaceFactLabel(): (label: string) => string {
  const t = useTranslations("place.facts");
  return (label) => (isKnown(label) ? t(FACT_KEYS[label]) : label);
}
