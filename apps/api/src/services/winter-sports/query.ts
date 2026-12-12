export function buildWinterSportsQuery(
  south: number,
  west: number,
  north: number,
  east: number,
): string {
  const bbox = `${south},${west},${north},${east}`;
  return `[out:json][timeout:30];(way["piste:type"](${bbox});relation["piste:type"](${bbox});way["aerialway"~"cable_car|gondola|chair_lift|mixed_lift|drag_lift|t-bar|j-bar|platter|rope_tow|magic_carpet"](${bbox}););out body geom;`;
}

export function buildWinterSportsAreaQuery(
  south: number,
  west: number,
  north: number,
  east: number,
): string {
  const bbox = `${south},${west},${north},${east}`;
  return `[out:json][timeout:20];(way["landuse"="winter_sports"](${bbox});relation["landuse"="winter_sports"](${bbox});relation["site"="piste"](${bbox}););out body geom;`;
}
