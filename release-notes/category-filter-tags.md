---
impacts: [breaking]
---

## What changes

The entries of `CATEGORY_FILTERS` from `@openmapx/integration-sdk/poi` can name further tags a place needs, in the new optional field `tags`. Mosques, for example, are now places of worship with `tags: { religion: "muslim" }`. ATMs also include banks, post offices and convenience stores with `tags: { atm: "yes" }`.

## Who is affected

Extension developers whose backend code builds its own place queries from `CATEGORY_FILTERS`. Code that reads only `key` and `value` now gets every place of worship for mosques, and every bank for ATMs. Operators and visitors need to do nothing.

## Required action

Apply `tags` in addition to `key` and `value`: a place belongs to the category when `osmTags[key] === value` and `Object.entries(tags ?? {}).every(([k, v]) => osmTags[k] === v)`.
