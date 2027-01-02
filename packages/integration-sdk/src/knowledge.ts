export type {
  KnowledgeContext,
  KnowledgeProvider,
  KnowledgeResult,
} from "@openmapx/core/domains/knowledge";
export type { PlaceFact } from "@openmapx/core/types/place";
export type {
  MetObservation,
  TideCurvePoint,
  TideDatum,
  TideEvent,
  TideHeightSource,
  TideResponseStation,
  TidesPayload,
  WaterLevelObservation,
} from "@openmapx/core/types/tides";
export { despikeSeries, findTideExtrema } from "@openmapx/core/utils/tideExtrema";
export type { TidesProvider } from "@openmapx/integration-framework/contracts/tides-provider";
export { withKnowledgeContributors } from "@openmapx/integration-framework/knowledge-contributors";
