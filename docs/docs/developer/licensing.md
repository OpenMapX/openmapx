---
description: Declare source terms, capture immutable licensing receipts, and render required attribution.
title: Declare licences and display credits
---

Use this contract when declaring provider terms, capturing result credits, or rendering attribution. For the repository's own code licences, see [LICENSING.md](https://github.com/OpenMapX/openmapx/blob/main/LICENSING.md).

Data-source declarations and captured result receipts use the same portable `Licensing` contract from `@openmapx/mobility-core/licensing`. A manifest source requires `licensing` with at least one binding (use `unknown` when appropriate). An `Attribution` may omit it when no licence declaration is known. Use structured bindings for display. The integration/package's own `license` remains its SPDX code licence; it grants no rights to provider data.

```json
{
  "version": 1,
  "bindings": [
    {
      "scope": "software",
      "subject": "Routing engine",
      "license": { "kind": "spdx", "expression": "MIT" }
    },
    {
      "scope": "data",
      "subject": "OpenStreetMap routing data",
      "license": { "kind": "spdx", "expression": "ODbL-1.0" }
    }
  ]
}
```

Each binding identifies one subject and scope: `data`, `imagery`, `style`, `software` or `service`. Engine/specification licences belong to software; API account restrictions belong to service. Neither licenses the output data. Distinct suppliers and mandatory notices remain distinct even if they use the same licence. Software bindings appear in legal details; map and content credits display the applicable content and service bindings.

For a registered grant, use its exact [SPDX identifier](https://spdx.org/licenses/), including version and jurisdiction. A pure expression can use `AND` for simultaneous obligations, `OR` for a verified choice on the same subject and `WITH` for a registered exception. A slash or semicolon in an upstream label does not establish that relationship. Split independent subjects into bindings. Do not infer data rights from an engine's licence or from public availability.

An SPDX licence's name links one page wherever it is credited: leave out its `url`, or give the page `licenceLink` from `@openmapx/mobility-core/licensing` returns (the licence steward's current address, the deed for Creative Commons). Credits that differ only in where their licence links cannot be shown as one, so the same data credited by two sources would appear twice. A source's own licensing page, such as a portal's dataset page, belongs in `declarations`, where full credits link it as the source's terms.

Custom terms require a self-contained definition:

```json
{
  "scope": "service",
  "subject": "Example API",
  "license": {
    "kind": "custom",
    "namespace": "extension:example",
    "id": "LicenseRef-Example-API-Terms",
    "name": "Example API Terms of Use",
    "url": "https://example.com/terms",
    "version": "2026-10"
  },
  "conditions": ["Use the account plan applicable to this request"]
}
```

Reuse a reference only for the same terms. Capture the definition and reviewed conditions with the record; a client never resolves an old receipt against a mutable licence catalogue. Installed extensions use their own stable namespace; there is no global registration API. A custom reference is descriptive metadata, not a permission approval. An installed extension such as OpenConditions continues to decide redistribution from its reviewed policy IDs and effective rights, independently of display bindings.

Other descriptors are explicit: `{ "kind": "unknown", "raw": "..." }`, `{ "kind": "per-item", "raw": "..." }`, `{ "kind": "public-domain", "name": "U.S. Public Domain" }`, or `{ "kind": "status", "id": "CC-PDM-1.0" }`. Missing versions, per-file grants, public-domain evidence and status marks must not become invented SPDX grants. Original supplier declarations can be retained in `declarations: [{ "text": "...", "url": "https://..." }]`; these are evidence, not combined display labels or a permission selector. Bindings retain the actual conditions and required wording separately in `conditions` and `notice`. Source-wide `attributionText` remains the publisher's original required notice. Manifest `dataSources[].notes` is operator/privacy context and is not copied into result credits. Put required wording in `attribution`, or in the relevant binding's `notice`/`conditions`. A captured receipt's own `notes` is reserved for supplied credit or modification notices and remains available in Credits.

Set `modified: true` on a receipt whose shown data was changed or derived from what the source published. Many licences require that a changed version's credit say so: CC BY's "indicate if You modified the Licensed Material", the Datenlizenz Deutschland's and GeoNutzV's "Veränderungshinweis", NLOD's "indicate that changes have been made". Presenting data is not changing it, and CC BY allows the technical changes another format needs. So the flag is set only where what is shown says something the source did not:

- Presentation, never flagged:
  - encoding, units, rounding, number and date formatting, reprojection;
  - tiles and images shown as served;
  - choosing which records and fields to show;
  - a stated value shown by a label or icon of the same or a coarser but true meaning, including a standard scale (WMO precipitation intensity, the Douglas sea state);
  - arithmetic restatement (a delay from two stated times);
  - drawing a location a source references;
  - several sources side by side, each with its own credit.
- Modified: a value mapped to a different meaning (fix such a mapping rather than flag it), a value filled in as if the source stated it, values of several sources blended into one, or a line or area redrawn.
- Derived: a value computed from the data, such as an assessed severity, an index, an aggregate like a mean rating, or a speed rated against a baseline.
- Changed upstream: a service an integration reads documents that it changed the original data (a weather provider set with `changesSourceData`). CC BY asks to retain such an indication.

`buildAttributionPresentation` adds the viewer's wording ("data modified") beside a flagged credit, in both the compact notice and the full credit, when the credit's data licence asks for a change notice. Licences that ask none (CC0, DL-DE-ZERO, ODbL, OGL and the others `requiresChangeNotice` lists) get no wording. A licence it cannot place, or a credit without one, gets it. A modified receipt and an unchanged receipt of the same source stay separate credits.

`parseLicensing` validates and copies the complete bounded structure. Unknown versions, malformed expressions, undefined custom references and unsafe licence URLs are rejected. `parseContributors`, snapshot/union helpers, field receipts, GeoJSON/MVT serialization and native wire validation retain every nested binding and definition. Receipts returned by these helpers are frozen, and records share them: spread a receipt to derive a changed one. Malformed field receipt maps are rejected as a whole, so a bad child cannot silently inherit an unrelated parent's credit. `readCapturedContributors` and `readCapturedFieldContributors` distinguish absent metadata from a present malformed capture: malformed values become authoritative empty receipts/maps, so acquisition and display cannot borrow a fallback grant.

Use `formatLicensing` for plain labels, `licensingLinks` for structured labels and links, and the host's `buildLicensingHtml` / `buildRuntimeAttributionHtml` for safe HTML. Server-rendered pages import these helpers from the focused `@openmapx/core/attribution` entry point, which does not import React hooks. Registered identifiers, full names and links derive from the shared SPDX registry; an expression retains every atom/exception link. Custom names come from the captured definition. Do not rebuild labels by replacing hyphens, guessing a licence from a URL substring, or splitting raw composite strings.

Per-file imagery captures `licensing`, creator, file page and notices before caching. Built-in photo providers use `withPhotoContributors` for the same immutable receipt shape as other records. Community companions must return canonical `contributors` and `fieldContributors` for the actual items/fields; licensing metadata does not substitute for contribution provenance. Presentation must still credit only retained items and rendered geometry after filters, viewport and zoom rules. Placement follows the reviewed contract below.

## Implementation checklist

1. Declare each source and its data, imagery, style, software, or service obligations in the manifest. Use an explicit unknown descriptor where rights are unresolved.
2. Capture the declaration and the actual item/field contributors before acquisition and caching. Preserve explicit empty receipts.
3. Project receipts for retained records, fields, and rendered geometry. Do not credit a discarded item or borrow another image's licence.
4. Render through the shared host helpers and test full notices, unsafe URLs, unknown terms, and required branding on the affected surface.
5. Run `pnpm check-license-metadata` for declarations and the affected attribution tests from the repository root. Metadata validation does not establish that provider terms permit a proposed use.

The portable implementation is in `packages/extension-contracts/src/licensing.ts` and `attribution.ts`; `@openmapx/mobility-core` re-exports the licensing contract. Placement defaults live in `packages/mobility-core/src/attribution-placement.ts`, and host HTML rendering lives in `packages/core/src/attribution/attribution.ts`.

## Location tables

An installed provider extension (such as OpenConditions) may place some records with a third-party location reference table and name it on the record as `location.locationTable`: `{ ref, version, attribution?, license? }`. The provider's adapter credits a table that states a notice beside the record's sources, on road events and hazards records, native producer receipts included. The credit is one receipt per table edition, named `<ref> (<version>)`, with the notice kept verbatim as `attributionText` and the credit linking the table's licence.

It is credited under the record's own feed id rather than a source of its own. The table reaches OpenMapX only inside that feed's records and OpenMapX contacts no one for it, so it adds no data flow, privacy disclosure or legal-table row; like an aggregator's upstream publisher, it is a distinct receipt under the feed it came through. Map overlays therefore show it only while a record placed with it is drawn.

`license` is an id, not a captured definition. An SPDX id becomes that grant; a custom licence id that the provider extension defines maps to its own namespaced definition (for example `openconditions:licences`); any other id is kept as an `unknown` licence with the id as stated. No placement policy is captured, so the notice stays visible on every surface. Examples of tables credited this way by the OpenConditions extension:

| Table                                                                     | Used for                                                    | Licence                                                                                               |
| ------------------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| DGU _Upravne jedinice INSPIRE_ (State Geodetic Administration of Croatia) | Croatian county outlines of MeteoAlarm warnings, simplified | `LicenseRef-OD-HR`, [Otvorena dozvola / Open Licence (Croatia)](https://data.gov.hr/otvorena-dozvola) |
| TMC location code lists, such as BASt's LCL for Germany                   | Road events placed by Alert-C code                          | As the list states, such as `CC-BY-4.0`                                                               |

The Croatian Open Licence asks for the source, the date, a link to the dataset and a mark of changes with the data. The provider writes all four into the notice, so OpenMapX shows it unaltered.

## Attribution placement

The producer stores source/product requirements on `licensing.bindings[].attribution`, and captures them **before acquisition** with that record. Built-ins declare overrides in the exact manifest source binding; an installed provider extension such as OpenConditions declares `attributionPolicy` on the exact feed (or a reviewed custom licence definition), then copies it into that binding before publication. No database column, migration, global source-ID lookup or executable extension callback is needed. Cached data keeps its captured terms through refresh failures and catalogue changes.

The shared `@openmapx/mobility-core/attribution-placement` resolver supplies reviewed defaults for exact SPDX grants. CC BY/BY-SA 4.0, DL-DE-BY 2.0, NLOD 2.0, OGL 3.0 and other explicitly reviewed grants allow directly associated details. All atoms in `AND`/`OR` expressions must support that placement: presentation never selects an `OR` branch for the producer. Older/ported CC, ODbL, unknown, per-item and unreviewed custom terms remain visible by default. Software scope belongs in details and grants no rights to its sibling data. Public-domain data may omit named copyright credit, but separate API/service terms still apply. These defaults do not approve commercial use or redistribution.

A provider override takes precedence **only on its listed display surfaces**: `map`, `content`, or `image`. Review the exact product, plan and agreement, not just the licence label. For example, OpenMapTiles schema, OSM's deliberately retained compact credit, MapTiler branding, DWD/Open-Meteo adjacency, OpenWeather branding, MeteoAlarm source identification and Windy courtesy links have source-specific treatment. Missing/private agreements stay unresolved and visible; visible credit cannot cure a missing usage grant.

```json
{
  "placement": "visible",
  "surfaces": ["map", "content"],
  "basis": "provider-terms",
  "reviewedAt": "2026-10-14",
  "evidenceUrls": ["https://example.com/terms"],
  "reason": "The provider requires its linked name beside the displayed data",
  "compactText": "© <a href=\"https://example.com/\">Example publisher</a>"
}
```

Every override requires dated evidence and a reason. `compactText` certifies an actual permissible minimum; omit it if full wording must remain visible. The full original notice, author/publisher, licence links, conditions, modifications, notes and receipt time remain in the directly accessible attribution dialog. `basis: "unresolved"` cannot authorize details or abbreviated wording. Optional `includePublisher: true` keeps the actual captured record publisher adjacent to the service notice (for example, a warning's national issuing service). `prominence: "normal"` preserves a provider's ordinary-text-size requirement. `logo` selects an approved local asset (`openweather`, `mapillary`, `maptiler`, `tdx`); arbitrary remote assets cannot be requested through this metadata. Adding branding requires a reviewed host asset and source policy. An installed integration brings its own source's logo instead: `dataSources[].logoAsset` names an `.svg`, `.png` or `.webp` file under the integration's `assets/`. Packaging and installation refuse a declared logo that the archive does not ship as a regular file. Wherever the source's credit is shown beside the data, the host shows that file next to it, served from the integration's files at their current digest, 18 px high, linked to the source's `url` and named by its `name`. The logo comes only from the first enabled integration that declares the source id, the same declaration the registry uses for the source. The credit itself still comes from the source's attribution and licensing metadata.

`buildAttributionPresentation(receipt, surface)` applies the captured rules to the current map, content or image. Use `projectAttributionPresentations` to combine the results. Only equivalent notices can share visible wording. Check the actual link targets, required logos and any change notice. Two sources with the same name can have different terms or retrieval times.

Use `AttributionStrip` for built-in content. It shows required notices beside the data and puts eligible provenance in **Credits**. For sections in one scrolling view, wrap them in `AttributionDetailsGroup` to share one action. Credit the displayed rows after filtering and limiting. Keep distinct file captions, adjacent provider notices and embedded map controls with their own content. Put controls outside clickable cards and key file credit controls by provider and file so switching files closes stale details. Capture date is separate from the image receipts.

To show a common notice once, choose the group that contains all the data it describes. Use `placement="footer"` when a mobile sheet needs to pin the notice while the user scrolls.

- Set `shareNotices="place"` on a place panel to share plain source names and standard ODbL notices across its header and active tab. In a list of places, set `placeList` on each result's `AttributionStrip`.
- Set `shareNotices="journey"` for route results, charging plans and journey details. The group can also share the reviewed [Transitous source link](https://transitous.org/api/) and the [Swiss transport source reference](https://opentransportdata.swiss/en/terms-of-use/). Keep each operator's own requirements with the data they cover.
- Use `keepVisibleWithContent` when a notice must stay beside a chart, forecast or other item. Keep image credits with their images. Leave unfamiliar requirements visible with the item until reviewed.

Pass only the suppliers of the fields each section displays. The footer reuses matching wording and links on the visible map. It keeps its **Credits** action if any details, including retrieval times, are missing from the map's disclosure. A view that covers the map must show its own credits. On a public share, wrap the map and its content in one `VisibleMapCreditsProvider` and set `shareWithContent` on that map's `MapCredits`. Leave independent minimaps out of the group.

A popup uses the same placement rules and opens its full credits in place. Pass the popup's own captured suppliers. Register the layer independently for [map credits](./integration-system.md#map-overlays). A tooltip or the general licences page cannot replace the disclosure for the current results. The web SDK retains its optional source chips. Supply a safe source URL to link a chip. Without one, the source is still available in the local credits. `maxVisible` limits only those chips.

Full photo captions also recognize the reviewed `CC-BY-SA-3.0-DE` port's reasonable-placement/equal-prominence rule in [§4(c)](https://creativecommons.org/licenses/by-sa/3.0/de/legalcode). Keep the linked creator and exact licence visible; put complete reuse instructions and secondary links in the associated file-credit dialog. The [Berlin Cathedral photographer's published instructions](https://commons.wikimedia.org/wiki/File:Berliner_Dom_Herbst.jpg) explicitly permit a clearly associated credits list. Do not treat all jurisdiction suffixes as reviewed or override an explicit producer placement policy.

Gallery thumbnails and small links to a place or neighborhood are navigational previews. `PhotoAttribution`'s `thumbnail` mode uses a directly associated, keyboard-accessible file-credits button for reviewed grants, including ordinary CC BY/BY-SA 2.x through 4.0, CC0 and declared public domain. Every unselected preview retains its own one-action details; the selected full image keeps its normal caption. Earlier CC equal-prominence clauses are handled by giving all thumbnail credits the same presentation, not by attributing only the selected file. This is a contextual placement decision, not a general exemption for thumbnails. Explicit visible policies, required branding and unreviewed grants retain visible captions. Do not clip those notices or infer permission from a Wikimedia source name.

See [CC BY 4.0 §3(a)(2)](https://creativecommons.org/licenses/by/4.0/legalcode.en), [CC BY-SA 2.0 §4(c)](https://creativecommons.org/licenses/by-sa/2.0/legalcode.en), and Wikimedia's [small-screen attribution guidance, pages 24 to 27](https://upload.wikimedia.org/wikipedia/commons/e/e5/Attributing_Creative_Commons_Content_-_A_guide.pdf).

Images keep their actual creator, file page, file licence and embedded watermarks. Capture API/service obligations separately; a platform manifest is not the grant for an individual photograph. Built-in photo/imagery acquisition uses `capturePhotoProviderContributors` or the explicit-source `captureStreetLevelProviderContributors`. Camera views/sections retain their own contributors so an image does not borrow a neighbouring camera's branding. Panoramax adapters share `panoramaxAuthor` from `@openmapx/core`; producer-role provider metadata precedes the string `geovisio:producer`, and absent creators stay unknown. External embedded players retain their own branding and load under the existing consent boundary.

On phones the map credits follow the exposed edge of the map. The expanded sheet leaves room for the measured notices beneath the search or route controls. If the keyboard or a small screen leaves too little room, the same credits move to the bottom of the sheet. The information button opens **Map credits**. Embedded maps use the available map width to choose between the label and an accessible information icon. Keep [OpenStreetMap](https://osmfoundation.org/wiki/Licence/Attribution_Guidelines) and [OpenMapTiles](https://github.com/openmaptiles/openmaptiles/blob/master/LICENSE.md) visible when using their data and schema. [OpenFreeMap's own acknowledgement](https://openfreemap.org/#attribution) is optional and appears in **Map credits**.

The offline viewer can show **© OpenStreetMap (ODbL)** and **© OpenMapTiles.org** for the exact reviewed sources. The local dialog retains the full notices and URLs. Keep other archive notices intact and credit the guidance cue separately from the route geometry. Use `serializeAttributionDetail` with the text format for local disclosures that must include readable destinations without opening a browser.

All map surfaces retain required notices without clipping, ellipsis or a hidden scroll area. Eligible complete notices move into a labelled details dialog with keyboard/touch access and focus restoration. Let mandatory notices wrap and reserve the space they take. Keep the selected layers active. Exports, recordings and screenshots need their own source-specific review because an interactive dialog is unavailable there.
