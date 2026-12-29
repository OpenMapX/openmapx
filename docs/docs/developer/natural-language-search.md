---
title: Natural-language search providers and API
description: Configure provider chains, privacy policy, structured output, and the parse API.
---

# Natural-language search providers and API

The `search-nlp` integration turns query text into a validated search intent. For the map interaction and consent controls, see [Natural-language search](../features/search.md#natural-language-search). Operators configure the provider chain and credentials in the integration's admin page.

## Provider architecture

Parsing runs through one **ordered provider array**, tried from left to right. The first provider that returns a valid structured intent wins. A failed or timed-out provider advances to the next definition. A valid low-confidence intent can still stop the provider chain; the client separately decides whether to offer it as a natural-language search. If the array contains no `keyword` definition, the deterministic keyword parser is appended automatically as the final safety net.

The keyword parser reads English and German. It answers only if it can explain every word of the query as a kind of place, a cuisine, a condition or a place to search near. Otherwise it returns an intent without selectors and a confidence of 0.2, and the browser searches for the text instead, so “Café Central” is still found by name. Words it knows but cannot filter by, such as “quiet” or “tonight”, are listed in `unmapped_attributes`.

The default parsing chain uses only local providers. The subsequent map search can still send terms to external geocoders and place providers.

```json
[
  { "id": "local", "type": "ollama", "model": "gemma3:4b-it-qat" },
  { "id": "keyword", "type": "keyword" }
]
```

| Provider type       | What it connects to                         | Credential                 | Cloud                             |
| ------------------- | ------------------------------------------- | -------------------------- | --------------------------------- |
| `keyword`           | Built-in deterministic parser               | None                       | No                                |
| `ollama`            | Ollama's OpenAI-compatible API              | None                       | No; public endpoints are rejected |
| `anthropic`         | Anthropic Claude                            | `anthropicApiKey`          | Yes                               |
| `openai`            | OpenAI Responses or Chat Completions        | `openaiApiKey`             | Yes                               |
| `google`            | Google Gemini                               | `googleApiKey`             | Yes                               |
| `openrouter`        | OpenRouter and its model/provider catalogue | `openrouterApiKey`         | Yes                               |
| `openai-compatible` | Any compatible local or hosted endpoint     | `compatibleApiKey` or none | Declared by `local`               |

All model-backed providers use the AI SDK through direct provider instances. OpenMapX does not route them through the Vercel AI Gateway, so no Vercel account, gateway key, or gateway model identifier is involved.

### Common provider fields

Every definition has an operator-chosen `id`; it is not restricted to a fixed provider enum. This allows multiple models or endpoints of the same type in one chain.

| Field       | Required                | Meaning                                                                                                        |
| ----------- | ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| `id`        | Yes                     | Unique lowercase identifier, 1 to 64 characters: letters, digits, `.`, `_`, and `-`                            |
| `type`      | Yes                     | One of the provider types listed above                                                                         |
| `label`     | No                      | Operator-facing/result label; otherwise derived from type and model                                            |
| `model`     | All except `keyword`    | Exact model identifier understood by that provider                                                             |
| `timeoutMs` | Model-backed types only | Per-attempt timeout, 250 to 120,000 ms; defaults to 10 seconds for Ollama and 3 seconds for the other adapters |

Provider order is significant. Provider IDs must be unique even when their types differ. The full normalized definition participates in the intent-cache key, while the short-lived circuit breaker is isolated by provider ID. Definitions of the same built-in type share that type's vault credential; each definition can still select a different model, label, timeout, and position.

### Provider-specific fields

`keyword` has no additional fields.

| Type                | Additional fields                                                                                                                                                                        |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ollama`            | Optional `baseURL`, which must use a private/local hostname or IP. OpenMapX appends `/v1` and defaults to the enabled `local-ai` service, then `http://localhost:11434`.                 |
| `openai`            | `api` may be `responses` (default) or `chat`.                                                                                                                                            |
| `openrouter`        | `providerOrder` (default `[]`), `allowFallbacks` (default `true`), `dataCollection` (`deny` by default), and `zeroDataRetention` (`true` by default).                                    |
| `openai-compatible` | `baseURL`, `credential` (`compatibleApiKey` by default, or `none`), `supportsStructuredOutputs` (default `true`), `local` (default `false`), and processor metadata for cloud endpoints. |

The built-in Anthropic, Google, and OpenAI adapters need only their model and optional common fields.

### Configure a model

Choose a model identifier supported by your provider and account. Use a unique ID for each definition, keep credentials in **Credentials** and check the processor disclosure before enabling cloud access. For example, to disable model inference, use only the keyword parser.

```json
[{ "id": "keyword", "type": "keyword" }]
```

For a compatible server that accepts JSON mode without OpenAI-style `json_schema`, set `supportsStructuredOutputs` to `false`. OpenMapX still validates the returned object before using it. For OpenRouter, verify the chosen model and provider accept your data collection, retention and fallback restrictions.

## Structured output and fallback behavior

The AI SDK gives every model the same typed-output interface, but provider JSON Schema dialects differ. OpenMapX therefore uses a portable wire schema with required arrays and nullable variant fields to avoid unsupported schema unions, then normalizes and validates it against the stricter application intent schema.

Each attempt uses:

- structured object output with schema validation;
- temperature `0` and a 1,024-token output limit;
- no SDK-level retry (`maxRetries: 0`), because the ordered chain owns fallback;
- an explicit per-provider timeout; and
- AI SDK telemetry disabled.

Invalid JSON, schema violations, provider errors, and timeouts all move to the next provider. A failed cloud provider opens a 60-second circuit breaker so subsequent searches do not repeatedly wait for an unhealthy service.

## Privacy and consent

To offer cloud parsing, configure a provider and any required credential, then approve `search-nlp-cloud` in the [provider settings](../administration/integrations-administration.md#ai-assisted-search-disclosure). The server checks the current approval and the configured mode before routing a request.

- **`strict`** excludes cloud providers from both parsing and the public list of active processors.
- **`consent`** (default) requires a signed-in user and an explicit opt-in. The disclosure sets `cloudRequiresSignIn` and anonymous parses report cloud as unavailable.
- **`open`** also accepts signed-out requests and lets API clients defer the cloud decision to the server. The web app still asks before authorizing cloud processing.

The browser needs the list of processors from `GET /api/integrations` before it offers cloud AI. It stores a choice locally for the current account or signed-out visitor, the disclosed providers and the policy. Users can withdraw it in [Settings → Search → Cloud AI search](../features/search.md#privacy-and-consent). A parse response alone never triggers a cloud retry.

Every cloud call must fit both Valkey budgets, the deployment's daily total (`cloudRequestsPerDay`) and the caller's hourly share (`cloudRequestsPerClientPerHour`). The hourly budget applies per signed-in user or, for anonymous requests in open mode, per client network. A refused call leaves the provider's circuit breaker unchanged. The search uses local providers instead and skips caching that answer. Without a reachable Valkey, the server skips cloud processing.

The model prompt includes the **full query text and rounded map center**. For cloud providers, the server rounds latitude and longitude to at most two decimal places, even when the local model uses more. A lower setting also reduces the precision sent to the cloud. The query itself can include exact coordinates, addresses or other personal information. OpenMapX omits account identifiers and map bounds from the prompt. Cache keys include the complete provider chain and whether cloud was authorized, so a cloud-produced result cannot satisfy a local-only request.

When cloud is active, OpenMapX publishes secret-free processor metadata on the legal pages. Built-in providers supply their own metadata; custom cloud-compatible definitions must supply `id`, `name`, `countryCode`, and an HTTPS `privacyUrl`. See [AI-assisted search disclosure](../administration/integrations-administration.md#ai-assisted-search-disclosure).

**Cloud is off by default.** The shipped configuration has no cloud definition or cloud credential.

## Administration and operational settings

Open **Admin → Integrations**, select `search-nlp` and open **Configuration**. Provider definitions are edited as JSON; the API validates nested objects, discriminated provider shapes, URLs, conditional processor requirements, bounds, and unknown properties before saving them. Credentials remain in the vault-backed Credentials tab. `providers` is the sole provider/model configuration surface; there is no parallel per-vendor model or endpoint setting.

| Setting                         | Default                    | Meaning                                                                                |
| ------------------------------- | -------------------------- | -------------------------------------------------------------------------------------- |
| `providers`                     | Local Ollama, then keyword | Ordered definitions described above                                                    |
| `privacyMode`                   | `consent`                  | `strict`, `consent`, or `open`                                                         |
| `roundCoordsDecimals`           | `2`                        | Decimal places for local prompts and cache keys (0 to 5). Cloud prompts use at most 2. |
| `intentCacheTtlSeconds`         | `86400`                    | Parsed-intent cache lifetime                                                           |
| `rateLimitPerIpPerHour`         | `200`                      | Parses per client network per hour; see the API notes below                            |
| `cloudRequestsPerDay`           | `1000`                     | Cloud provider calls per day for the whole deployment                                  |
| `cloudRequestsPerClientPerHour` | `20`                       | Cloud provider calls per hour for one user or client network                           |

Definitions whose required credential is absent are skipped with an operator warning. If the whole provider array is invalid, for example because of duplicate IDs or a public endpoint marked `local`, OpenMapX logs the validation error and uses the safe local-first defaults.

To run Ollama, enable the optional **`local-ai`** backend [service](../install/managing-services.md). OpenMapX checks each configured Ollama model during setup and pulls a missing model as a best-effort background operation.

See [Configuration](../install/configuration.md#natural-language-search) for environment overrides and service resource settings.

**Local inference needs RAM.** The `local-ai` service has a default memory limit of 8 GiB. A small instruction-tuned model such as `gemma3:4b-it-qat` can run on CPU; larger models benefit from a GPU. If you do not want local inference, use the keyword parser alone or configure a cloud provider under the desired privacy mode.

## Parse API

Custom clients can call `POST /api/integrations/search-nlp/parse`. The request body is:

```json
{
  "query": "wheelchair-accessible museums near the station",
  "mapCenter": [13.405, 52.52],
  "mapBbox": {
    "south": 52.48,
    "west": 13.32,
    "north": 52.56,
    "east": 13.49
  },
  "lang": "en",
  "cloudAccess": "deny"
}
```

`mapCenter` is `[longitude, latitude]`. `query`, `mapCenter`, and `mapBbox` are required; `lang` is optional. A `query` longer than 500 characters is rejected with `400` and `{ "error": "The query is too long", "code": "QUERY_TOO_LONG" }`; a caller over its quota gets `429` with code `RATE_LIMITED`, and a parse that fails upstream `502` with code `NLP_UNAVAILABLE`. `cloudAccess` is the caller's choice, deliberately explicit and fail-closed; the server still decides:

| Value             | Behavior                                                                             |
| ----------------- | ------------------------------------------------------------------------------------ |
| `deny`            | Local and keyword providers only; also the default for missing or unknown values     |
| `consented`       | Allows cloud in `open`, and in `consent` for a signed-in user; `strict` overrides it |
| `defer-to-server` | Allows cloud only when the operator selected `open`                                  |

For either cloud option, include a `cloudScope` string matching the account and the `search-nlp` disclosure from `GET /api/integrations`. Explain the full query and two-decimal limit before requesting a choice. Use scope version 2 for that notice and ask again if the user accepted an earlier version. Missing or outdated values limit the request to local parsing. To calculate it, use the lowercase hexadecimal SHA-256 digest of the UTF-8 bytes of the following expression. Use the signed-in user ID or `null` for `userId`, preserve both lists in their original order and use the exact values from the disclosure `d`.

```js
JSON.stringify([
  2,
  userId,
  d.cloudConsentRequired,
  d.cloudRequiresSignIn ?? false,
  d.cloudProviderLabels,
  d.cloudProcessors.map(({ id, name, countryCode, privacyUrl }) => [
    id,
    name,
    countryCode,
    privacyUrl,
  ]),
]);
```

The digest lets the server detect a stale choice. The client must still present the recipients and collect the user's decision before sending `consented`.

The response includes the validated `intent`, its `resolvedBbox`, provider ID and label, whether a model produced it (`ai`), whether that result used cloud, whether cloud is available under the current policy and needs consent, the available cloud provider labels, and whether the intent came from cache. A request rejected by the hourly limit returns `429` with `Retry-After: 3600`. The limit is counted per client network (an IPv4 address or an IPv6 /64), using the key the host derives from the trusted peer address; nothing in the request can choose or change it. With Valkey the count is atomic. If Valkey is configured but unreachable, the request is served by the keyword parser alone, since neither cloud spend nor local model time can be metered. The host dispatcher separately applies its own per-client limit. Parsing or spatial-resolution failure can return `502`. The browser falls back to plain visible-area search when parsing fails or produces no plausible intent.

### Intent application and area resolution

`near me` maps to `current_view` in the model prompt. A `near_place` constraint uses the first registered geocoding provider; no provider or no result keeps the supplied viewport. Coordinate and named-place constraints resolve to a box with 0.02 degrees on each side of the center, rather than a guaranteed walking radius. A geocoder exception can fail the request.

The browser applies the returned filter, supported hours constraints, and sort order after accepting the intent. Unknown descriptive words do not become verified place attributes. Query edits, place selection, opening Directions, or disabling AI search invalidate the pending submission.

## Troubleshooting

| Symptom                                       | Check                                                                                                |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Cloud definition never runs                   | Check the credential, provider order, operator approval, privacy mode and current `cloudScope`.      |
| Custom endpoint is rejected                   | Cloud endpoints require HTTPS and processor metadata; local endpoints require a private hostname/IP. |
| Compatible endpoint rejects `response_format` | Set `supportsStructuredOutputs` to `false`.                                                          |
| Ollama requests use the wrong path            | Configure the Ollama server root; OpenMapX appends `/v1`.                                            |
| Every model falls back to keyword             | Inspect provider warnings for timeout, invalid model ID, or structured-output validation errors.     |
| A recently failed cloud provider is skipped   | Wait up to 60 seconds for its circuit breaker after correcting the underlying problem.               |
