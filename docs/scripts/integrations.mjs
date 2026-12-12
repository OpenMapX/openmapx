// The docs image builds from docs/ alone. Commit only the fields used by the
// directory and check them against the repository before the isolated build.
import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

const root = new URL('../../integrations/', import.meta.url);
const output = new URL('../src/integrations.json', import.meta.url);
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const link = (value) => (/^https?:\/\//.test(value) ? value : null);

// Some host features have no integration title or explanatory text of their own.
const summaries = {
  'overlay-traffic-flow': 'Shows traffic speeds on the map when a traffic source is available.',
  'road-conditions': 'Collects road incidents and displays them on the map.',
  'search-nlp':
    'Interprets searches in everyday language. A configured language model can receive the query.',
  'search-suggestions':
    'Combines suggestions from enabled providers as you type. These can include transit stops.',
  'ride-partner':
    'Stores Yango and Karhoo credentials. Neither partner provides rides through OpenMapX.',
};

function entry(id) {
  const file = (name) => new URL(join(id, name), root);
  const manifest = read(file('manifest.json'));
  const strings = existsSync(file('strings/en.json')) ? read(file('strings/en.json')) : {};
  const fields = manifest.configSchema?.properties ?? {};
  const checks = [manifest.healthCheck ?? []].flat();
  const credentials = Object.entries(fields)
    .filter(([, field]) => field['x-openmapx-secret'])
    .map(([key, field]) => ({
      label: field.title || key,
      url: link(field['x-openmapx-setup']?.url),
      checkedBy: checks
        .filter((check) => check.requiredConfigKeys?.includes(key))
        .map((check) => check.name || 'health check'),
    }));
  const sources = (manifest.dataSources ?? []).map((source) => {
    const sent = strings.dataSources?.[source.sourceId]?.dataSent;
    if (!sent) throw new Error(`Missing English data disclosure for ${id}/${source.sourceId}`);
    const service = source.licensing.bindings?.find((binding) => binding.scope === 'service');
    const licenses = (source.licensing.declarations ?? []).map(({text, url}) => ({
      text,
      url: link(url),
    }));
    const terms = link(source.termsUrl) ?? link(service?.license.url);
    return {
      name: source.name,
      licenses,
      // Show a plain-text preview only. The application's credits keep the original links.
      credit: source.attribution?.replace(/<\/?a\b[^>]*>/gi, '') ?? null,
      sent,
      exposure: source.endUserExposure,
      commercial: source.commercialUse,
      privacy: link(source.providerPrivacyUrl),
      terms: licenses.some((item) => item.url === terms) ? null : terms,
    };
  });
  return {
    id,
    name:
      strings.name ||
      manifest.name ||
      id.replaceAll('-', ' ').replace(/^./, (c) => c.toUpperCase()),
    description: summaries[id] || strings.description || manifest.description,
    domains: manifest.domains,
    enabled: fields.enabled?.default !== false,
    dependencies: manifest.dependencies ?? [],
    requires: (manifest.requires ?? []).map((r) => ({
      name: r.service || r.capability,
      optional: r.optional === true,
    })),
    credentials,
    sources,
  };
}

const entries = readdirSync(root)
  .filter((id) => !id.startsWith('_') && existsSync(new URL(`${id}/manifest.json`, root)))
  .sort()
  .map(entry);
const data = JSON.stringify(entries, null, 2) + '\n';
if (process.argv.includes('--check')) {
  if (readFileSync(output, 'utf8') !== data) {
    throw new Error(
      'Integration directory is out of date. Run pnpm -C docs directory and commit docs/src/integrations.json.',
    );
  }
} else {
  writeFileSync(output, data);
}
