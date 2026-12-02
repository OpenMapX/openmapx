// Turbopack requires at least one file matching the dynamic import glob pattern
// `@integrations/${id}/map-control`. This placeholder satisfies that requirement.
// It is never loaded at runtime — only integrations with `frontend.mapControl`
// in their manifest are mounted by MapControlHost.
export default function Placeholder() {
  return null;
}
