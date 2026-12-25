/**
 * The worker copied to `public/runtime` for a MapLibre version. Server components
 * use this too, and the bundler cannot compile `maplibre-gl` for them: nothing in
 * this module may lead to that package, not even through a dynamic import.
 */
export function mapLibreWorkerUrl(version: string): string {
  return `/runtime/maplibre-gl/${version}/maplibre-gl-worker.mjs`;
}
