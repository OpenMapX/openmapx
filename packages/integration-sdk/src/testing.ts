import {
  createMockIntegrationContext as createHostMockIntegrationContext,
  type MockContextOverrides,
  type MockIntegrationContext,
} from "@openmapx/integration-framework/testing";

export {
  type CapturedRegistrations,
  createFencedMemoryCache,
  createNoopLogger,
  createPassthroughCache,
  createRecordingReply,
  type FakeHttpClient,
  type FakeHttpRequest,
  type FakeHttpResponder,
  type FakeMobilityHttpRequest,
  type FakeMobilityHttpTransport,
  type FencedMemoryCache,
  fakeDatabaseClient,
  fakeHttpClient,
  fakeMobilityHttpTransport,
  httpStatus,
  loadFixture,
  loadJsonFixture,
  type MockContextOverrides,
  type MockIntegrationContext,
  nth,
  type RecordedReply,
  type RouteRequest,
  routeRequest,
} from "@openmapx/integration-framework/testing";

/**
 * Build an `IntegrationContext` backed by inert fakes. Pass overrides for
 * the pieces a test cares about (typically `config` + `http`). The returned
 * `registered` collects everything `setup(ctx)` wires up.
 */
export function createMockIntegrationContext(
  overrides: MockContextOverrides = {},
): MockIntegrationContext {
  return createHostMockIntegrationContext(overrides);
}
