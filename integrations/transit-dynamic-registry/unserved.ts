/**
 * Catalogue entries whose endpoint does not serve their area. One that is gone
 * fails every request, which would mark every board there as possibly missing
 * departures. Checked 2026-12-24.
 */
export const UNSERVED_IDS: ReadonlySet<string> = new Set([
  "at/ivb-hafas-mgate", // answers "not found"; VVT covers Innsbruck
  "de/db-regio-hafas-mgate", // bnav.hafas.de no longer resolves
  "de/hvv-hafas-mgate", // hvv-app.hafas.de no longer resolves
  "de/mobil-nrw-hafas-mgate", // nrw.hafas.de no longer resolves
  "de/vrn-hafas-mgate", // vrn.hafas.de no longer resolves
  "us/cmta-hafas-mgate", // capmetro.hafas.cloud no longer resolves
  "us/dart-hafas-mgate", // listed for Dallas, answers for DART in Des Moines
]);
