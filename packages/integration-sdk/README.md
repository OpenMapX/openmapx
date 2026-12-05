# @openmapx/integration-sdk

Types and helpers for OpenMapX extension backends, including `IntegrationContext`, provider contracts, HTTP clients and test factories.

```sh
npm install @openmapx/integration-sdk
```

`openmapx-ext build` leaves this package and its subpaths external. Never bundle the SDK into an extension: OpenMapX provides it at runtime, preserving the host's shared instances and source policies. Private workspace implementations are inlined into the SDK's published files; consumers install no private host packages.

The SDK's major version matches the `platform` protocol major. Once its API report is frozen, its minor matches the protocol minor. The first publication uses `1.0.0`. See [extension compatibility](https://docs.openmapx.org/developer/extension-compatibility/) for the protocol and deprecation policy.

Use the root entry point for context and registration contracts, domain subpaths for provider types and helpers, and `@openmapx/integration-sdk/testing` for `createMockIntegrationContext`. The exported `api-report.json` records the public surface used by `openmapx-ext lint`.

Throw `ProviderDeclinedError` from `@openmapx/integration-sdk/errors` when a provider cannot answer a request. Reasons are `no-coverage` (outside its coverage), `no-data` (inside coverage, but the source publishes none of the requested data), `unsupported` (unsupported mode or option), and `unavailable` (required service missing). The chain tries the next provider. The first three use the observable, non-counted `input` health outcome; `unavailable` counts as a connection failure. Missing measurements are never replaced with fabricated values.

Apache-2.0.
