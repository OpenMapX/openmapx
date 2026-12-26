import { expectTypeOf } from "vitest";
import type z from "zod/v4";
import type {
  coverageRegionsResponseSchema,
  coverageReportSchema,
  coverageSourceDetailSchema,
} from "../report-schemas";
import type { CoverageRegionsResponse, CoverageReport, CoverageSourceDetail } from "../types";

/** The schemas must produce exactly the read models rendered by the admin page. */
export function verifyCoverageResponses(): void {
  expectTypeOf<z.output<typeof coverageReportSchema>>().toEqualTypeOf<CoverageReport>();
  expectTypeOf<
    z.output<typeof coverageRegionsResponseSchema>
  >().toEqualTypeOf<CoverageRegionsResponse>();
  expectTypeOf<z.output<typeof coverageSourceDetailSchema>>().toEqualTypeOf<CoverageSourceDetail>();
}
