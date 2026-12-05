import type {
  HostIntegrationContext,
  IntegrationContext,
} from "@openmapx/integration-framework/context";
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

/** The members only built-ins receive; the compiler keeps the list complete. */
const HOST_ONLY_MEMBERS: Readonly<
  Record<Exclude<keyof HostIntegrationContext, keyof IntegrationContext>, true>
> = {
  attributionIndex: true,
  providerHealth: true,
  metricsRecorder: true,
  cursorCodec: true,
  registerDisclosure: true,
  emit: true,
  on: true,
  getIntegrationsByDomain: true,
  getProviderOrder: true,
  getProviderOrderFingerprint: true,
  getDisallowedIntegrationIds: true,
  getRoadConditionsPolicySnapshot: true,
};

/**
 * Build an `IntegrationContext` backed by inert fakes. Pass overrides for
 * the pieces a test cares about (typically `config` + `http`). The returned
 * `registered` collects everything `setup(ctx)` wires up. It has the members
 * an installed integration receives and no others; unlike the host's frozen
 * context, a test may replace them.
 */
export function createMockIntegrationContext(
  overrides: MockContextOverrides = {},
): MockIntegrationContext {
  const ctx = createHostMockIntegrationContext(overrides) as unknown as Record<string, unknown> & {
    registered: Record<string, unknown>;
  };
  for (const member of Object.keys(HOST_ONLY_MEMBERS)) delete ctx[member];
  delete ctx.registered.disclosures;
  return ctx as unknown as MockIntegrationContext;
}
