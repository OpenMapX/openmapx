export interface OsmFilter {
  key: string;
  value: string;
}

export interface CategoryFilter extends OsmFilter {
  /** What else the place has to be tagged with, such as the religion of a place of worship. */
  tags?: Readonly<Record<string, string>>;
}

export function matchesCategoryFilter(
  { key, value, tags = {} }: CategoryFilter,
  osmTags: Readonly<Record<string, string>>,
): boolean {
  return osmTags[key] === value && Object.entries(tags).every(([k, v]) => osmTags[k] === v);
}

const worship = (religion: string): CategoryFilter => ({
  key: "amenity",
  value: "place_of_worship",
  tags: { religion },
});

/**
 * Overpass query filters for each category.
 * CategoryId strings are the shared contract with packages/core.
 * The OSM tag mappings are the API's own concern and live here.
 * The first filter is what the category is named after: search suggestions
 * leave out the preset for it, since the category already stands for it, and
 * the only one whose places may be listed without a name.
 */
export const CATEGORY_FILTERS: Record<string, CategoryFilter[]> = {
  restaurants: [
    { key: "amenity", value: "restaurant" },
    { key: "amenity", value: "cafe" },
    { key: "amenity", value: "fast_food" },
    { key: "amenity", value: "bar" },
    { key: "amenity", value: "pub" },
  ],
  hotels: [
    { key: "tourism", value: "hotel" },
    { key: "tourism", value: "hostel" },
    { key: "tourism", value: "motel" },
    { key: "tourism", value: "guest_house" },
    { key: "tourism", value: "apartment" },
  ],
  activities: [
    { key: "tourism", value: "attraction" },
    { key: "tourism", value: "theme_park" },
    { key: "tourism", value: "zoo" },
    { key: "tourism", value: "aquarium" },
    { key: "leisure", value: "park" },
    { key: "leisure", value: "playground" },
  ],
  museums: [
    { key: "tourism", value: "museum" },
    { key: "tourism", value: "gallery" },
  ],
  transit: [
    { key: "public_transport", value: "station" },
    { key: "railway", value: "station" },
    { key: "highway", value: "bus_stop" },
    { key: "railway", value: "tram_stop" },
    { key: "amenity", value: "ferry_terminal" },
  ],
  pharmacies: [{ key: "amenity", value: "pharmacy" }],
  atms: [
    { key: "amenity", value: "atm" },
    { key: "amenity", value: "bank", tags: { atm: "yes" } },
    { key: "amenity", value: "post_office", tags: { atm: "yes" } },
    { key: "shop", value: "convenience", tags: { atm: "yes" } },
  ],
  cafes: [{ key: "amenity", value: "cafe" }],
  bars: [
    { key: "amenity", value: "bar" },
    { key: "amenity", value: "pub" },
    { key: "amenity", value: "biergarten" },
  ],
  supermarkets: [
    { key: "shop", value: "supermarket" },
    { key: "shop", value: "grocery" },
    { key: "shop", value: "convenience" },
  ],
  hospitals: [{ key: "amenity", value: "hospital" }],
  doctors: [
    { key: "amenity", value: "doctors" },
    { key: "amenity", value: "clinic" },
  ],
  dentists: [{ key: "amenity", value: "dentist" }],
  gyms: [
    { key: "leisure", value: "fitness_centre" },
    { key: "leisure", value: "sports_centre" },
  ],
  libraries: [{ key: "amenity", value: "library" }],
  cinemas: [{ key: "amenity", value: "cinema" }],
  banks: [{ key: "amenity", value: "bank" }],
  car_repair: [
    { key: "shop", value: "car_repair" },
    { key: "amenity", value: "car_wash" },
  ],
  parking: [
    { key: "amenity", value: "parking" },
    { key: "amenity", value: "parking_space" },
  ],
  fuel: [{ key: "amenity", value: "fuel" }],
  schools: [
    { key: "amenity", value: "school" },
    { key: "amenity", value: "university" },
    { key: "amenity", value: "college" },
  ],
  kindergartens: [
    { key: "amenity", value: "kindergarten" },
    { key: "amenity", value: "childcare" },
  ],
  ambulance_stations: [
    { key: "amenity", value: "ambulance_station" },
    { key: "emergency", value: "ambulance_station" },
  ],
  fire_stations: [{ key: "amenity", value: "fire_station" }],
  police: [{ key: "amenity", value: "police" }],
  parks: [
    { key: "leisure", value: "park" },
    { key: "leisure", value: "nature_reserve" },
    { key: "leisure", value: "garden" },
  ],
  churches: [
    worship("christian"),
    { key: "building", value: "church" },
    { key: "building", value: "chapel" },
  ],
  post_offices: [{ key: "amenity", value: "post_office" }],
  ev_charging: [{ key: "amenity", value: "charging_station" }],
  swimming: [
    { key: "leisure", value: "swimming_pool" },
    { key: "leisure", value: "water_park" },
    { key: "sport", value: "swimming" },
  ],
  nightlife: [
    { key: "amenity", value: "nightclub" },
    { key: "amenity", value: "casino" },
    { key: "amenity", value: "stripclub" },
  ],
  bakeries: [
    { key: "shop", value: "bakery" },
    { key: "shop", value: "pastry" },
  ],
  aeds: [{ key: "emergency", value: "defibrillator" }],
  toilets: [{ key: "amenity", value: "toilets" }],
  laundromats: [
    { key: "shop", value: "laundry" },
    { key: "shop", value: "laundromat" },
  ],
  hairdressers: [
    { key: "shop", value: "hairdresser" },
    { key: "shop", value: "beauty" },
    { key: "shop", value: "barber" },
  ],
  opticians: [
    { key: "shop", value: "optician" },
    { key: "healthcare", value: "optometrist" },
  ],
  // Not the bottle banks at every other corner, which are tagged as containers.
  recycling: [{ key: "amenity", value: "recycling", tags: { recycling_type: "centre" } }],
  car_rental: [{ key: "amenity", value: "car_rental" }],
  car_sharing: [{ key: "amenity", value: "car_sharing" }],
  bicycle_rental: [{ key: "amenity", value: "bicycle_rental" }],
  airports: [
    { key: "aeroway", value: "aerodrome" },
    { key: "aeroway", value: "terminal" },
  ],
  beaches: [{ key: "natural", value: "beach" }],
  viewpoints: [{ key: "tourism", value: "viewpoint" }],
  camping: [
    { key: "tourism", value: "camp_site" },
    { key: "tourism", value: "caravan_site" },
  ],
  dog_parks: [{ key: "leisure", value: "dog_park" }],
  drinking_water: [{ key: "amenity", value: "drinking_water" }],
  veterinarians: [{ key: "amenity", value: "veterinary" }],
  blood_donation: [{ key: "healthcare", value: "blood_donation" }],
  mosques: [worship("muslim"), { key: "building", value: "mosque" }],
  synagogues: [worship("jewish"), { key: "building", value: "synagogue" }],
  temples: [
    worship("buddhist"),
    worship("hindu"),
    worship("shinto"),
    worship("sikh"),
    worship("taoist"),
    worship("jain"),
    { key: "building", value: "temple" },
    { key: "building", value: "shrine" },
  ],
  markets: [{ key: "amenity", value: "marketplace" }],
  shopping_malls: [
    { key: "shop", value: "mall" },
    { key: "shop", value: "department_store" },
  ],
  bookstores: [{ key: "shop", value: "books" }],
};
