// Redirects stay outside the search index and sitemap. Generate them after
// Docusaurus has validated the real pages, with a fallback for non-JS clients.
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';

const redirects = {
  'releases/0.1.0-alpha.1': 'releases/2027.1.0-beta.1',
  'features/air-quality-eccc': 'features/air-quality#regional-differences',
  'features/air-quality-uk-air': 'features/air-quality#regional-differences',
  'features/air-quality-map': 'features/air-quality#air-quality-monitor-map',
  'features/crowd-reports': 'guides/openconditions',
  'features/map-framing': 'features/map-layers#align-to-streets',
  'features/natural-language-search': 'features/search#natural-language-search',
  'features/schematic-transit-map': 'features/public-transit#schematic-transit-map',
  'guides/cost-optimization': 'administration/integrations-administration#choose-where-requests-go',
  'administration/services-administration': 'install/managing-services',
  'administration/platform-configuration': 'install/configuration',
  'administration/user-erasure': 'administration/data-subject-requests#user-erasure',
  'administration/transit-reachability':
    'administration/motis-operations-profiles#transit-reachability',
  'developer/air-quality-eccc': 'developer/air-quality-integrations#source-specific-limits',
  'developer/air-quality-uk-air': 'developer/air-quality-integrations#source-specific-limits',
  'developer/air-quality-eea-ground': 'developer/air-quality-integrations#source-specific-limits',
  'developer/air-quality-monitor-api': 'developer/air-quality-integrations#air-quality-monitor-api',
  'developer/transit-platform-investigation':
    'developer/transit-integrations#journey-platform-enrichment',
  'developer/business-name-address-retrieval':
    'developer/discovery-evaluation#business-and-address-search',
  'developer/map-comparison-baseline': 'developer/discovery-evaluation#map-comparison',
  'developer/user-data-confidentiality-architecture': 'developer/user-data-trust-model',
  'developer/voice-input': 'developer/mobile-architecture#voice-input',
  'developer/ride-integrations': 'developer/integration-system#ride-providers',
  'developer/transit-navigation': 'developer/navigation-performance#transit-navigation',
  'developer/self-hosting-replay': 'developer/ci-performance#replay-a-database-workload',
  'developer/contributing-process': 'developer/development-setup#contribute',
};

const build = new URL('../build/', import.meta.url);
for (const [from, to] of Object.entries(redirects)) {
  const [page, anchor] = to.split('#');
  const canonical = new URL('/' + page, 'https://docs.openmapx.org');
  const html = readFileSync(new URL(page + '/index.html', build), 'utf8');
  const headings = [...html.matchAll(/<(?:h[1-6]|span) [^>]*?id="?([^" >]+)/g)].map(
    (match) => '#' + match[1],
  );
  if (anchor && !headings.includes('#' + anchor)) throw new Error(`Missing redirect anchor: ${to}`);
  const destination = new URL(from + '/', build);
  mkdirSync(destination, {recursive: true});
  writeFileSync(
    new URL('index.html', destination),
    `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Page moved | OpenMapX</title>
<link rel="canonical" href="${canonical}">
<meta name="robots" content="noindex">
<script>location.replace('/${page}' + location.search + (${JSON.stringify(headings)}.includes(location.hash) ? location.hash : '${anchor ? '#' + anchor : ''}'))</script>
<meta http-equiv="refresh" content="0;url=/${to}">
<a href="/${to}">Continue to the guide</a></html>\n`,
    {flag: 'wx'},
  );
}
