export function buildRouteGeometryQuery(relationId: number): string {
  return `[out:json][timeout:25][bbox:-90,-180,90,180];relation(id:${relationId})["route"];out body geom;way(r);out body;`;
}
