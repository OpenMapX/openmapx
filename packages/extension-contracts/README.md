# @openmapx/extension-contracts

Portable manifest types, validators and compatibility rules for OpenMapX extension authors. OpenMapX and its authoring CLI use these same implementations.

For local qualification or a version not available on npm, build and install
the exact package tarball in a separate consumer project:

```sh
pnpm --filter @openmapx/extension-contracts pack --out /tmp/extension-contracts.tgz
# In a separate consumer project:
npm install /tmp/extension-contracts.tgz
```

The delivered package contains compiled ESM JavaScript, TypeScript declarations, structural JSON Schemas and its Apache-2.0 licence. It supports Node.js 24 and newer. It has no OpenMapX workspace, database, Docker, React or network-client dependency. Browser support has not been qualified.

## Supported entry points

| Import                                                                                                    | Purpose                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@openmapx/extension-contracts`                                                                           | Main manifest validators and types, artifact validation and compatibility                                                                          |
| `/integration`                                                                                            | Integration manifests, source metadata and semantic validation                                                                                     |
| `/service`                                                                                                | Service manifests and static provenance-aware community policy                                                                                     |
| `/extension`                                                                                              | Component bundles, configuration and catalog shapes                                                                                                |
| `/platform`                                                                                               | Extension protocol versions and compatibility checks (`incompatibleRequirements`, `HOST_PLATFORM_VERSIONS`)                                        |
| `/artifact`                                                                                               | Declarative archive metadata and compatibility checks                                                                                              |
| `/archive`                                                                                                | Integration archive layout, per-kind limits, migration numbering and the message-file check (`checkIntegrationMessages`, `MESSAGE_FILE_MAX_DEPTH`) |
| `/grants`                                                                                                 | Grant identifiers, approved-grants records and the database-request grammar                                                                        |
| `/contributors`, `/attribution`, `/licensing`                                                             | Captured contributor receipts and structured licence metadata                                                                                      |
| `/identifiers`, `/media-hosts`, `/capabilities`                                                           | Source and component identifiers, media-host matching and capability names                                                                         |
| `/semver`                                                                                                 | Semantic-version validation and precedence                                                                                                         |
| `/schemas`                                                                                                | Structural authoring schemas from `createAuthoringSchemas()`                                                                                       |
| `/schemas/integration.json`, `/schemas/service.json`, `/schemas/extension.json`, `/schemas/artifact.json` | Packaged editor schemas                                                                                                                            |

`/licensing-schema` also exports the portable structural licensing schema.

Subpaths are supported interfaces. Files outside these exports are implementation details.

## Validate an extension

```ts
import { validateExtensionManifest } from "@openmapx/extension-contracts/extension";

const result = validateExtensionManifest({
  id: "example",
  name: "Example",
  version: "0.1.0",
  platform: "1.0",
  services: [
    {
      repo: "https://github.com/example/companion",
      ref: "v0.1.0",
      service: "example-service",
    },
  ],
  config: [
    {
      key: "mode",
      default: "fixture",
      targets: [{ component: "service:example-service", key: "MODE" }],
    },
  ],
});

if (!result.valid) throw new Error(result.errors.join("; "));
```

`config` entries are the extension's settings: one value per entry, entered or generated once for the whole extension, reaching every target. The validator enforces the manifest's own rules: a lowerCamel `key` of at most 64 characters, unique, at most 64 entries; 1 to 16 `targets`, each `{ component: "service:<id>" | "integration:<id>", key }` for a component the manifest declares (a service key in `UPPER_SNAKE`, an integration key in lowerCamel) or `{ capability }` for a well-known or namespaced capability; at most one entry per component key and per capability; `generated` only with `secret`; no `default` on a secret, and a `default` of at most 4,096 characters; a capability target only on a secret entry. The installing host also checks each entry against the target fields (a secret field needs a secret entry, a non-secret field must be a string field, a default must be accepted) and that a capability target names a capability a platform service consumes and a service of the extension provides. A generated value is 32 random bytes in lower-case hexadecimal (`GENERATED_SECRET_BYTES`), created once and kept across updates. See [Extension settings](https://docs.openmapx.org/developer/building-an-external-extension/#extension-settings-config) for how values are delivered, checked and kept across updates.

An integration artifact is declarative unless its manifest declares a prebuilt backend or web bundle (`backend.entry`, `frontend.entry`); `/archive` names their paths and limits. Authors compile backend code against `@openmapx/integration-sdk` and browser code against `@openmapx/web-sdk`; `openmapx-ext build` leaves those SDKs external so the host supplies their instances. These contracts do not expose `IntegrationContext`, arbitrary host routes or Docker operations. A service makes its data available through a supported host protocol or an integration adapter, including an installed adapter built with the SDK.

## Validation and authority

The manifest validators check shape and applicable static semantics. `validateManifest(input, { firstParty: false })` and `validateServiceManifest(input, { firstParty: false })` apply the community rules: a declared `platform`, a semantic `version`, `quality: "community"`, no unknown top-level keys, and capability and data-type names that are well-known or namespaced as `<vendor>/<name>`. The service validator additionally applies the community sandbox policy. What a valid community service needs beyond the default sandbox (host paths, host networking, devices, GPU, capabilities, privileged mode, a logging driver, platform services, reachability, peer networks, database roles) is not an error but a grant: `deriveGrants(manifest)` in `/service` lists the grant ids an administrator approves at install, `describeGrants` adds kind and risk, and `missingGrants(manifest, approved)` names those not yet approved. A host also refuses a community service without an image digest, which `serviceImagePinProblem(manifest)` reports. Extension, service and integration ids are lowercase slugs of at most 48 characters (`componentIdSchema` in `/identifiers`). The host derives provenance from the actual installation location; data supplied by an extension cannot establish first-party authority. The CLI always validates services as community services.

Structural JSON Schemas help editors and non-TypeScript authors; they describe community manifests. Their `$id` is keyed by the extension protocol, `https://openmapx.org/schemas/extension-contracts/1.0/<name>.json`, not by the package version. Runtime validators additionally handle structured licensing, normalization, media-host rules, component references and community policy. Schema identifiers do not imply that those URLs host downloadable schemas. Use the files shipped in the package.

Neither schema validity nor an offline preflight proves that a host can download, install, start or trust a component. Installation also checks actual artifacts, source policy, privileges, configuration and runtime readiness.

## Version identities

The npm package version, OpenMapX product version, extension protocol version and artifact format version have separate meanings. Protocol `1.0` is not a statement that OpenMapX has reached a supported product `1.0` release.

A protocol requirement uses exactly `major.minor`: the host must have the same major and an equal or greater minor. Manifest validation checks the syntax; use `satisfiesPlatformVersion(required, current)` to check a particular host. `incompatibleRequirements(requirements, host)` compares a list of components with both protocols of a host (this package's versions by default) and names each requirement it does not meet; a component's `webPlatform` is compared only when it ships web code. The CLI composes both checks before validating or writing a bundle. Archive metadata has its own `schemaVersion`; compatible earlier protocol minors do not require byte-identical host versions.

Captured provenance distinguishes missing information from an explicit empty receipt. Preserve that distinction and all required notices through service caches and responses. The code licence does not grant rights to upstream datasets or images.

## Development

```sh
pnpm --filter @openmapx/extension-contracts check-types
pnpm --filter @openmapx/extension-contracts generate:schemas
pnpm --filter @openmapx/extension-contracts build
pnpm check-packed-packages
```

Regenerate schemas after changing manifest shapes or the extension protocol version; the build rejects stale schema content, including versioned identifiers.

The workspace resolves source entry points. `pnpm pack` applies `publishConfig.exports` to deliver JavaScript and declaration entry points from `dist`; release automation must publish that verified tarball. The clean-consumer gate checks the packed metadata and exercises JavaScript, strict TypeScript, CLI scaffolds and declarative artifacts outside the monorepo.
