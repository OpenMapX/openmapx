/** Settlement sub-divisions we surface as "neighbourhoods" in the city panel. */
const NEIGHBORHOOD_PLACE = "suburb|neighbourhood|quarter|borough|city_block";

export function buildNeighborhoodsQuery(
  south: number,
  west: number,
  north: number,
  east: number,
): string {
  const bbox = `${south},${west},${north},${east}`;
  return (
    `[out:json][timeout:25];(` +
    `node["place"~"^(${NEIGHBORHOOD_PLACE})$"](${bbox});` +
    `way["place"~"^(${NEIGHBORHOOD_PLACE})$"](${bbox});` +
    `relation["place"~"^(${NEIGHBORHOOD_PLACE})$"](${bbox});` +
    `);out center tags;`
  );
}
