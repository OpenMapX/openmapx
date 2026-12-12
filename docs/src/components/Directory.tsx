import React, {useState} from 'react';
import Heading from '@theme/Heading';
import integrations from '../integrations.json';

const functionNames: Record<string, string> = {
  geocoding: 'Address search (geocoding)',
  routing: 'Directions (routing)',
  'poi-search': 'Points of interest',
  'search-nlp': 'Natural-language search',
  'gtfs-catalog': 'Transit feeds (GTFS)',
};
const label = (domain: string) =>
  functionNames[domain] ?? domain.replaceAll('-', ' ').replace(/^./, (c) => c.toUpperCase());
const domains = Array.from(new Set(integrations.flatMap((item) => item.domains))).sort((a, b) =>
  label(a).localeCompare(label(b), 'en'),
);
const exposure: Record<string, string> = {
  'server-only': 'Server request',
  'build-time': 'During data preparation',
  direct: 'Direct browser contact',
  proxied: 'Proxied through OpenMapX',
  mixed: 'Server and browser contact',
};
const use: Record<string, string> = {
  yes: 'Commercial use listed as allowed',
  conditional: 'Check commercial conditions',
  no: 'No commercial use',
  unknown: 'Commercial rights unconfirmed',
};

export default function Directory() {
  const [query, setQuery] = useState('');
  const [domain, setDomain] = useState('');
  const words = query.toLowerCase().trim().split(/\s+/);
  const matches = integrations.filter((item) => {
    if (domain && !item.domains.includes(domain)) return false;
    const text = [
      item.id,
      item.name,
      item.description,
      ...item.domains,
      ...item.domains.map(label),
      ...item.sources.map((s) => s.name),
      ...item.credentials.map((c) => c.label),
      ...item.requires.map((r) => r.name),
    ]
      .join(' ')
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });

  return (
    <div className="directory">
      <div className="directory-filters">
        <label>
          Integration or source
          <input
            type="search"
            value={query}
            placeholder="Try MapTiler or MOTIS"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label>
          Function
          <select value={domain} onChange={(event) => setDomain(event.target.value)}>
            <option value="">All functions</option>
            {domains.map((value) => (
              <option key={value} value={value}>
                {label(value)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p role="status">
        {matches.length} of {integrations.length} integrations
      </p>
      {!matches.length && (
        <p>
          Try a shorter name or choose <strong>All functions</strong>. For base map providers, see{' '}
          <a href="/guides/map-tiles">map tiles</a>.
        </p>
      )}
      {matches.map((item) => (
        <section key={item.id}>
          <Heading as="h2" id={item.id}>
            {item.name}
          </Heading>
          <div className="directory-status">
            <code>{item.id}</code>
            <span>{item.enabled ? 'On' : 'Off'} by default</span>
          </div>
          {item.description && <p>{item.description}</p>}
          {item.dependencies.length > 0 && <p>Depends on {item.dependencies.join(', ')}.</p>}
          {item.requires.length > 0 && (
            <p>
              Services or capabilities include{' '}
              {item.requires
                .map((r) => r.name + (r.optional ? ' (optional)' : ' (required)'))
                .join(', ')}
              .
            </p>
          )}
          {item.credentials.length > 0 && (
            <details>
              <summary>Credential settings ({item.credentials.length})</summary>
              <ul>
                {item.credentials.map((c, i) => (
                  <li key={i}>
                    {c.url ? <a href={c.url}>{c.label}</a> : c.label}
                    {c.checkedBy.length > 0 && ' — needed for ' + c.checkedBy.join(', ')}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {item.sources.length > 0 && (
            <details>
              <summary>Data sent and source terms ({item.sources.length})</summary>
              {item.sources.map((s, i) => (
                <div key={i} className="directory-source">
                  <strong>{s.name}</strong> · {exposure[s.exposure]}
                  <p>{s.sent}</p>
                  {s.credit && (
                    <p>
                      <strong>Credit</strong> · {s.credit}
                    </p>
                  )}
                  <small>
                    {s.licenses.map((license, j) => (
                      <React.Fragment key={j}>
                        {license.url ? <a href={license.url}>{license.text}</a> : license.text}
                        {' · '}
                      </React.Fragment>
                    ))}
                    {use[s.commercial]}
                    {s.terms && (
                      <>
                        {' '}
                        · <a href={s.terms}>Terms</a>
                      </>
                    )}
                    {s.privacy && (
                      <>
                        {' '}
                        · <a href={s.privacy}>Provider privacy</a>
                      </>
                    )}
                  </small>
                </div>
              ))}
            </details>
          )}
        </section>
      ))}
    </div>
  );
}
