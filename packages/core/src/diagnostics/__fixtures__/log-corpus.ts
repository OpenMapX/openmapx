export const PLANTED = {
  ipv4: "203.0.113.47",
  ipv6: "2001:db8::8a2e:370:7334",
  email: "erika.mustermann@example.net",
  coordinate: "48.137154,11.576124",
  uuid: "0193b0c7-1d2e-7c3a-9f00-4b1d2e3f4a5b",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk",
  hex: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  password: "hunter2-Planted",
  domain: "maps.example.org",
  parentDomain: "www.example.org",
  instanceDir: "/home/erika/openmapx",
  search: "Marienplatz+8+München",
  address: "Marienplatz 8, 80331 München",
  personName: "Erika Mustermann",
  semicolonCoordinate: "48.137154;11.576124",
  lonFirst: "lon=11.57612&lat=48.13715",
} as const;

export const CORPUS: Array<{ service: string; line: string }> = [
  {
    service: "api",
    line: `{"level":30,"time":1764064800000,"msg":"request completed","req":{"url":"/api/search?q=${PLANTED.search}","remoteAddress":"${PLANTED.ipv4}"}}`,
  },
  {
    service: "api",
    line: `{"level":50,"time":1764064800000,"msg":"user ${PLANTED.email} failed","err":{"type":"DatabaseError","message":"failed for ${PLANTED.uuid}"}}`,
  },
  { service: "api", line: `not json at all ${PLANTED.email}` },
  {
    service: "valhalla",
    line: `2026/11/25 10:00:00.123 [ERROR] Route request failed for ${PLANTED.coordinate} -> 48.1500,11.5800`,
  },
  {
    service: "nominatim",
    line: `2026-11-25 10:00:00: Query: GET /search?q=${PLANTED.search}&format=json from ${PLANTED.ipv4}`,
  },
  {
    service: "photon",
    line: `10:00:00.000 [qtp] WARN  c.k.photon.App - search failed: ${PLANTED.address}, ${PLANTED.lonFirst}`,
  },
  {
    service: "motis",
    line: `[2026-11-25 10:00:00.000] routing from ${PLANTED.semicolonCoordinate} failed`,
  },
  {
    service: "traefik",
    line: `${PLANTED.ipv4} - - [25/Nov/2026:10:00:00 +0000] "GET /api/places/${PLANTED.uuid} HTTP/2.0" 200 512 "-" "Mozilla/5.0" 1 "api@file" "http://openmapx-api:3001" 3ms`,
  },
  {
    service: "postgis",
    line: '2026-11-25 10:00:00.000 UTC [1] ERROR:  duplicate key value violates unique constraint "user_name_key"',
  },
  {
    service: "postgis",
    line: `2026-11-25 10:00:00.000 UTC [1] DETAIL:  Key (name)=(${PLANTED.personName}) already exists.`,
  },
  {
    service: "postgis",
    line: `2026-11-25 10:00:00.000 UTC [1] STATEMENT:  INSERT INTO "user" ("email") VALUES ('${PLANTED.email}')`,
  },
  {
    service: "data-manager",
    line: `{"level":40,"time":1764064800000,"msg":"connecting to postgres://openmapx:${PLANTED.password}@openmapx-postgis:5432/openmapx"}`,
  },
  {
    service: "ops-agent",
    line: `rendered ${PLANTED.instanceDir}/infra/docker/compose.yml for ${PLANTED.domain} and ${PLANTED.parentDomain}`,
  },
  {
    service: "ops-agent",
    line: `{"event":"ops.operation","kind":"service.restart","caller":"api","target":"${PLANTED.uuid}"}`,
  },
  {
    service: "web",
    line: `Error: auth cookie ${PLANTED.jwt} rejected for tiles.${PLANTED.domain} at /api/tiles?key=${PLANTED.hex}`,
  },
  {
    service: "redis",
    line: `1:M 25 Nov 2026 10:00:00.000 * redis://default:${PLANTED.password}@openmapx-redis:6379 Ready to accept connections`,
  },
  {
    service: "rabbit-like",
    line: `amqp://worker:${PLANTED.password}@queue:5672/ vhost ready, key=${PLANTED.hex}, peer [${PLANTED.ipv6}]:5672`,
  },
];
