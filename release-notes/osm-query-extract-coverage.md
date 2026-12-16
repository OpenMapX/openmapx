---
impacts: [operator-action]
---

## What changes

regol-server answers only queries whose area lies wholly inside its extract. When Data Manager downloads an extract it also records the region's boundary from Geofabrik's `.poly`, and the API uses the boundary of the one extract in the OSM data directory. A query outside it goes to the next enabled engine, or to the public Overpass servers when **Allow public Overpass API** is on. A query partly outside it goes there first too; regol-server answers only when nothing else may be asked or answers, and that answer is not kept in the navigation caches. Before, a Germany extract answered a query in Tokyo or Prague with an empty list and nothing else was asked. An empty answer from an engine that covers the area still ends the search. When no other engine may be asked about an area wholly outside the extract, the query is reported as unavailable instead of empty.

## Who is affected

Installations that run regol-server on a regional extract. Overpass is asked as before, since its imported database cannot be tied to a recorded extract. With public Overpass allowed (the default), queries wholly or partly outside the extract, such as nearby places, route landmarks or neighbourhoods in another country, now reach `overpass-api.de` and possibly `overpass.kumi.systems`. With public Overpass off, those features report the data as unavailable wholly outside the extract, and answer from the extract alone at its edge.

## Required action

None to keep the documented behaviour. To keep every OSM query on your own engines, turn off **Admin → Settings → Map → OSM queries → Allow public Overpass API**. The boundary is recorded when the extract is downloaded. For an extract downloaded by an earlier version, run `openmapx data download osm <region>` again; an unchanged extract is not downloaded again. Until then, and for extracts without a Geofabrik boundary such as the planet file, regol-server is asked about every area, as before.
