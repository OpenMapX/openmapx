---
title: "Compare search results and map labels"
description: "Reproduce ranking and map behavior with controlled inputs, then inspect the rendered result."
---

# Compare search results and map labels

Use the offline evaluator to compare search ranking, identity, enrichment, place-sheet behavior, and navigation-engine replays. Add independently judged live observations when changing coverage or presentation. Synthetic tests do not establish current regional coverage or installed-device readiness.

## Run and compare

From the repository root:

```bash
pnpm discovery-eval --out /tmp/openmapx-eval-before
# Change application code, retaining the same inputs, cases and budgets.
pnpm discovery-eval --out /tmp/openmapx-eval-after \
  --baseline /tmp/openmapx-eval-before/report.json
```

The default output directory is ignored `.superpowers/eval-reports/latest`. Keep a baseline outside that directory so a later run cannot overwrite it. Each run writes `report.json` and `report.md`, with the application commit, dirty-tree flag, SHA-256 fingerprints of input fixtures, assertion suites, expectations and both map styles. Temporary Vitest evidence is removed after reporting; its error stacks and arbitrary test payloads are excluded from the saved report.

Protocol version 2 rejects a baseline with another version, catalog, budgets or case set or assertion inventory. Assertion names are retained as hashes, so a shortened passing suite cannot silently replace complete baseline evidence. Changed input fingerprints are listed separately from behavioral regressions. `appOnlyComparison` requires unchanged fingerprints, unchanged observation conditions/provider inputs, no supplied operator observations and two clean working trees; it establishes comparability, not causality. Commit intentional changes before capturing review evidence. A local experiment in a dirty tree is still useful, but its HEAD does not identify all code that ran.

The command invokes the existing suites without live provider requests. Those suites and the report/capture regressions run through ordinary `pnpm test` in CI; no paid API or deployed dataset is required. Exit status is nonzero for failed runs, missing/skipped required automated assertions or a comparison regression. Absent manual/unimplemented cases remain unavailable and do not block this offline gate. Supplied reviewed observations are scored: failed budgets or lost previously passing evidence produce a nonzero exit status. A live coverage failure is a useful measurement, not evidence that the evaluation tool is broken. A failure elsewhere in a selected suite still fails the run, even if individual catalog cases passed.

## Business and address search

Use the [business-name and address corpus](https://github.com/OpenMapX/openmapx/tree/main/scripts/discovery-eval/business-name-address) for fixed inputs, licences and replay commands. Keep source records, the raw provider response, adapter output, merged candidates, ranking and the final selection separate. A match on brand and distance can still select the wrong branch. Check source identities, house numbers and access points. Verify that pressing Enter selects the intended result and that opening its detail view preserves the same place.

## Map comparison

Compare the same style, theme, zoom, language, viewport, pixel ratio, data extract and camera. Try Berlin Mitte (52.520407, 13.404914), Aachen old town (50.7754, 6.0839), Neuss (51.1982, 6.6916) and Monschau (50.5545, 6.2407). Include both dense streets and smaller towns. Inspect actual readable labels, overlaps, hidden credits and place-sheet selection. A feature count includes labels that a reader may never see.

## Compare live observations

Before capture, set budgets for relevance, duplicate or wrong-branch results, label crowding, request volume, latency and partially loaded states. Pin deployment, provider, style and dataset revisions independently. Record missing evidence as unknown. Use separate runs for cold and warm caches. Keep query order stable, then reverse it as a control for cache effects. Do not clear shared production caches for an experiment.

Supply an operator-owned JSON manifest:

```bash
pnpm discovery-eval --evidence /tmp/operator/manifest.json \
  --out /tmp/operator/report
```

Use `scripts/discovery-eval/examples/control-before.json` as the **schema example**, not live evidence. Paths are resolved from the repository root. The strict schema requires version, assessor/time, region, deployment/style/extract/source revisions, provider/capabilities, reviewed-case query order, cache isolation, language/theme/viewport/DPR and observations. Revisions are `{ "value": null, "reason": "why unavailable" }` or a known value with a null reason. The local app commit and owned style/input hashes are recorded separately; a public runtime style checksum does not identify the deployment commit. A replication timestamp does not prove the extract date/checksum. Do not copy an old generation into a new manifest merely because the region is unchanged.

Each observation identifies its reviewed case, one evidence layer and processing stage, provenance (`live`, `recorded`, `synthetic`) and cache condition. Results contain only label, `[longitude, latitude]` and whether closure context was explicitly shown. Capture at the case's query/camera/zoom with zero pitch/bearing, and retain order for search. Record request count, latency in ms, useful readable POI/park labels and label-overlap count; use `null` for measurements not made. The schema rejects unknown fields, invalid coordinates/counts and duplicate case/layer observations; its errors omit rejected input. A single manifest is one capture per case/layer; use separate manifests for cold/warm or query-order comparisons.

Layer meanings are fixed:

- `data` / `source`: independently inspected imported/source records, not inferred from API output.
- `provider` / `raw-upstream`: permitted raw-upstream capture projected onto the judged entities.
- `normalization` / `adapted-api` or `client-ranking`: distinct stages; use separate reports to inspect both. Unlike stages cannot produce numeric deltas.
- `presentation` / `final-ui`: final readable browser rows/labels, selection and sheet state.
- `runtime` / `engine-replay` or `installed-device`: observed execution, distinct from the automated navigation-engine replay cases in the main report.

Do not relabel adapted API output as upstream. Existing recorded client-ranking cases and mocked adapter/cache cases remain separate in the automated catalog. The report retains supplied context, definitions, budgets, numerical measurements and each absent case/layer. Comparison reports list metric changes even when both runs pass, changed source/configuration or capture conditions, changed data/provider results, and lost passing evidence. Removing a previously measured value is an evidence regression even if the remaining entity results pass. Unknown revisions remain unknown; identical unknowns do not establish an application-only comparison. Operator manifests compare observed captures; `appOnlyComparison` is reserved for clean offline assertion runs without supplied observations, whose tested inputs are fingerprinted.

Keep captures outside Git unless they are reviewed fixtures. Remove credentials, private locations, account identifiers and raw provider payloads. Check supplier retention and redistribution rights before sharing.
