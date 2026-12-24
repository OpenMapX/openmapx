// Shared portable implementation; retained for existing host consumers.
// Named, not `export *`: Rollup keeps a namespace object for a star re-export of
// an external module, which puts runtime code into the SDK's declarations.
export {
  type Attribution,
  OPENSTREETMAP_ATTRIBUTION,
} from "@openmapx/extension-contracts/attribution";
