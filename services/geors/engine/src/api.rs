//! Private JSONv2 subset used by OpenMapX's geocoder and place resolver.
use std::collections::{BTreeMap, HashMap};

use anyhow::Result;
use geors::{
    Address, BBox, Contains, Hit, Layer, LonLat, OsmType, Place, PlaceRef, Reverse, Search,
};
use regol::{FeatureId, FeatureType};
use serde_json::{Value, json};

use crate::{
    Snapshot,
    index::{self, Object},
};

#[derive(Debug)]
pub struct BadRequest;
impl std::fmt::Display for BadRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("Invalid geocoder request")
    }
}
impl std::error::Error for BadRequest {}

fn feature_id(kind: OsmType, id: i64) -> FeatureId {
    let kind = match kind {
        OsmType::Node => FeatureType::Node,
        OsmType::Way => FeatureType::Way,
        OsmType::Relation => FeatureType::Relation,
    };
    FeatureId {
        kind,
        id: id as u64,
    }
}

fn osm_id(raw: &str) -> Result<FeatureId> {
    let Ok(PlaceRef::Osm(kind, id)) = raw.parse() else {
        return Err(BadRequest.into());
    };
    let key = feature_id(kind, id);
    if id <= 0 || id >= 1 << 52 || key.to_string() != raw {
        return Err(BadRequest.into());
    }
    Ok(key)
}

fn viewbox(raw: &str) -> Result<BBox> {
    let mut fields = raw.split(',');
    let mut next = || fields.next()?.parse::<f64>().ok().filter(|v| v.is_finite());
    let (Some(w), Some(y1), Some(e), Some(y2)) = (next(), next(), next(), next()) else {
        return Err(BadRequest.into());
    };
    // Forward search and place resolution send opposite latitude orders. At
    // the map edges, the caller's rectangular margin can cross a pole or 180°.
    let b = BBox::new(
        w.max(-180.),
        y1.min(y2).max(-90.),
        e.min(180.),
        y1.max(y2).min(90.),
    );
    if fields.next().is_some() || b.min_lon >= b.max_lon || b.min_lat >= b.max_lat {
        return Err(BadRequest.into());
    }
    Ok(b)
}

fn filters(raw: &str) -> Result<Vec<(String, String)>> {
    if raw.len() > 4096 {
        return Err(BadRequest.into());
    }
    let pairs: Vec<(String, String)> = serde_json::from_str(raw).map_err(|_| BadRequest)?;
    let valid = |s: &str| !s.trim().is_empty() && s.chars().count() <= 255;
    if !(1..=16).contains(&pairs.len()) || pairs.iter().any(|(k, v)| !valid(k) || !valid(v)) {
        return Err(BadRequest.into());
    }
    Ok(pairs)
}

fn area_layer(zoom: &str) -> Result<Option<Layer>> {
    match zoom {
        "3" => Ok(Some(Layer::Country)),
        "10" => Ok(Some(Layer::City)),
        "18" => Ok(None),
        _ => Err(BadRequest.into()),
    }
}

type Params = HashMap<String, String>;

fn point(params: &Params) -> Result<LonLat> {
    let number = |name: &str| {
        params
            .get(name)
            .and_then(|v| v.parse().ok())
            .ok_or(BadRequest)
    };
    let point = LonLat::new(number("lon")?, number("lat")?);
    if !point.is_valid() {
        return Err(BadRequest.into());
    }
    Ok(point)
}

fn search(params: &Params) -> Result<Search> {
    let query = params
        .get("q")
        .filter(|s| !s.trim().is_empty() && s.len() <= 1024)
        .ok_or(BadRequest)?;
    let limit = params
        .get("limit")
        .map_or("10", String::as_str)
        .parse()
        .map_err(|_| BadRequest)?;
    if !(1..=10).contains(&limit) {
        return Err(BadRequest.into());
    }
    let flag = |name: &str| match params.get(name).map(String::as_str) {
        Some("1") => Ok(true),
        Some("0") | None => Ok(false),
        _ => Err(BadRequest),
    };
    let request = Search::text(query)
        .limit(limit)
        .autocomplete(flag("dedupe")?);
    match (params.get("viewbox"), flag("bounded")?) {
        (Some(raw), true) => Ok(request.bbox(viewbox(raw)?)),
        (Some(raw), false) => Ok(request.near(viewbox(raw)?.center())),
        (None, true) => Err(BadRequest.into()),
        (None, false) => Ok(request),
    }
}

pub fn answer(snapshot: &Snapshot, path: &str, params: &Params, language: &str) -> Result<Value> {
    let language = params
        .get("accept-language")
        .map_or(language, String::as_str);
    let lang = language
        .split([',', ';', '-'])
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let get = |name: &str| params.get(name).map(String::as_str).ok_or(BadRequest);
    match path {
        "/search" => {
            let hits = snapshot.geo.search(&search(params)?)?;
            let results = hits
                .iter()
                .map(|hit| geocoded(snapshot, hit, &lang))
                .collect::<Result<_>>()?;
            Ok(Value::Array(results))
        }
        "/reverse" => reverse(
            snapshot,
            point(params)?,
            area_layer(get("zoom").unwrap_or("18"))?,
            &lang,
        ),
        "/nearby" => {
            let p = point(params)?;
            let elements = index::nearby(&snapshot.gol, p.lat, p.lon, &filters(get("filters")?)?)?;
            // Keep fallback evidence on the same immutable generation.
            let address = reverse(snapshot, p, None, &lang)?;
            Ok(json!({"elements":elements,"reverse":address}))
        }
        "/lookup" => {
            let raw = get("osm_ids")?;
            let id = osm_id(raw)?;
            let polygon = matches!(get("polygon_geojson"), Ok("1"));
            let Some(object) = snapshot.index.lookup(&snapshot.gol, id, polygon)? else {
                return Ok(json!([]));
            };
            let hits = snapshot
                .geo
                .lookup::<&str>(&[raw.parse().map_err(|_| BadRequest)?], &[])?;
            let hit = hits
                .first()
                .map(|hit| (&hit.place, hit.address(Some(&lang))));
            let mut row = project(id, Some(object), hit, &lang, true);
            row["gol"] = json!(snapshot.name());
            Ok(Value::Array(vec![row]))
        }
        _ => Err(BadRequest.into()),
    }
}

fn reverse(snapshot: &Snapshot, point: LonLat, area: Option<Layer>, lang: &str) -> Result<Value> {
    let hits = match area {
        Some(layer) => snapshot
            .geo
            .contains(&Contains::at(point).layers([layer]))?,
        None => snapshot.geo.reverse(&Reverse::at(point).radius_m(1000.))?,
    };
    match hits.first() {
        Some(hit) => geocoded(snapshot, hit, lang),
        None => Ok(json!({"error":"Unable to geocode"})),
    }
}

fn geocoded(snapshot: &Snapshot, hit: &Hit, lang: &str) -> Result<Value> {
    let place = &hit.place;
    let id = feature_id(place.osm_type, place.osm_id);
    let object = snapshot.index.lookup(&snapshot.gol, id, false)?;
    let mut row = project(
        id,
        object,
        Some((place, hit.address(Some(lang)))),
        lang,
        false,
    );
    row["gol"] = json!(snapshot.name());
    Ok(row)
}

type Tags = BTreeMap<String, String>;

fn category<'a>(tags: &'a Tags, place: Option<&'a Place>) -> (&'a str, &'a str) {
    if let Some(p) = place {
        return if p.layer == Layer::House {
            ("place", "house")
        } else {
            (&p.osm_key, &p.osm_value)
        };
    }
    for key in [
        "amenity",
        "shop",
        "tourism",
        "leisure",
        "historic",
        "aeroway",
        "railway",
        "public_transport",
        "highway",
        "boundary",
        "place",
        "natural",
        "building",
        "route",
        "landuse",
        "office",
        "craft",
        "man_made",
    ] {
        if let Some(value) = tags.get(key) {
            return (key, value);
        }
    }
    ("", "")
}

fn address(
    tags: &Tags,
    place: Option<&Place>,
    parents: Address,
    name: &str,
) -> BTreeMap<&'static str, String> {
    let mut parts = BTreeMap::new();
    for (key, value) in [
        ("suburb", parents.district),
        ("city", parents.city),
        ("county", parents.county),
        ("state", parents.state),
        ("country", parents.country),
        (
            "country_code",
            geors::normalize_country_code(&parents.country_code),
        ),
    ] {
        if let Some(value) = value {
            parts.insert(key, value);
        }
    }
    if let Some(p) = place {
        if !name.is_empty() {
            let key = match p.layer {
                Layer::Street => Some("road"),
                Layer::District => Some("suburb"),
                layer if layer.is_admin() => Some(layer.as_str()),
                _ => None,
            };
            if let Some(key) = key {
                parts.insert(key, name.into());
            }
        }
        for (key, value) in [
            ("house_number", &p.housenumber),
            ("road", &p.street),
            ("postcode", &p.postcode),
        ] {
            if let Some(value) = value {
                parts.insert(key, value.clone());
            }
        }
    }
    for (tag, key) in [
        ("addr:housenumber", "house_number"),
        ("addr:housename", "house"),
        ("addr:street", "road"),
        ("addr:place", "place"),
        ("addr:full", "full"),
        ("addr:postcode", "postcode"),
        ("addr:city", "city"),
        ("addr:town", "town"),
        ("addr:village", "village"),
        ("addr:state", "state"),
        ("addr:county", "county"),
    ] {
        if let Some(value) = tags.get(tag) {
            parts.insert(key, value.clone());
        }
    }
    if tags.get("admin_level").is_some_and(|level| level == "2")
        && tags
            .get("boundary")
            .is_some_and(|value| value == "administrative")
        && let Some(code) = tags
            .get("ISO3166-1:alpha2")
            .or_else(|| tags.get("ISO3166-1"))
            .and_then(|v| geors::normalize_country_code(v))
    {
        parts.insert("country_code", code);
        if !name.is_empty() {
            parts.insert("country", name.into());
        }
    }
    if let Some(code) = tags
        .get("addr:country")
        .and_then(|code| geors::normalize_country_code(code))
    {
        parts.insert("country_code", code);
    }
    parts
}

fn display(name: &str, parts: &BTreeMap<&str, String>, id: FeatureId) -> String {
    let get = |key: &str| parts.get(key).map(String::as_str);
    let road = get("road").or_else(|| get("place"));
    let street = [road, get("house_number")]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" ");
    let mut fields = Vec::new();
    for field in [
        Some(name),
        get("house"),
        Some(street.as_str()),
        get("full"),
        get("postcode"),
        get("city")
            .or_else(|| get("town"))
            .or_else(|| get("village")),
        get("state").or_else(|| get("county")),
        get("country"),
    ]
    .into_iter()
    .flatten()
    {
        if !field.is_empty() && !fields.contains(&field) {
            fields.push(field);
        }
    }
    if fields.is_empty() {
        id.to_string()
    } else {
        fields.join(", ")
    }
}

fn project(
    id: FeatureId,
    object: Option<Object>,
    hit: Option<(&Place, Address)>,
    lang: &str,
    lookup: bool,
) -> Value {
    // A merged street can be found by any constituent way. Interpolation
    // returns many house numbers under a single way. Neither supplies the
    // missing properties of a different (or unspecific) OSM object.
    let hit = hit.filter(|(p, _)| {
        feature_id(p.osm_type, p.osm_id) == id && !(lookup && p.osm_key == "addr:interpolation")
    });
    let (place, parents) = match hit {
        Some((p, address)) => (Some(p), address),
        None => (None, Address::default()),
    };
    let interpolated = place.is_some_and(|p| p.osm_key == "addr:interpolation");
    let mut result = json!({
        "osm_type":match id.kind {FeatureType::Node=>"node", FeatureType::Way=>"way", FeatureType::Relation=>"relation"},
        "osm_id":id.id,
        "importance":place.map_or(0.0,|p|p.importance),
    });
    // The tags, extent and label of an interpolation line belong to the
    // shared way. They cannot describe one generated house on that way.
    let tags = if let Some(object) = object.filter(|_| !interpolated) {
        result["lon"] = json!(object.lon.to_string());
        result["lat"] = json!(object.lat.to_string());
        let [w, s, e, n] = object.bbox;
        result["boundingbox"] = json!([s, n, w, e].map(|v| v.to_string()));
        if let Some(geometry) = object.geometry {
            result["geojson"] = geometry;
        }
        object.tags
    } else {
        Tags::new()
    };
    if let Some(p) = place {
        result["addresstype"] = json!(p.layer.as_str());
        if !lookup {
            result["lon"] = json!(p.center.lon.to_string());
            result["lat"] = json!(p.center.lat.to_string());
        }
    }
    if interpolated {
        result["interpolated"] = json!(true);
    }
    let name = tags
        .get(&format!("name:{lang}"))
        .or_else(|| tags.get("name"))
        .map(String::as_str)
        .or_else(|| place.and_then(|p| p.localized_name(Some(lang))))
        .or_else(|| {
            ["loc_name", "official_name", "short_name", "ref"]
                .into_iter()
                .find_map(|key| tags.get(key).map(String::as_str))
        })
        .unwrap_or("");
    let (key, value) = category(&tags, place);
    let parts = address(&tags, place, parents, name);
    let names: BTreeMap<_, _> = tags
        .iter()
        .filter(|(k, _)| *k == "name" || k.starts_with("name:"))
        .collect();
    result["name"] = json!(name);
    result["display_name"] = json!(display(name, &parts, id));
    result["address"] = json!(parts);
    result["category"] = json!(key);
    result["type"] = json!(value);
    result["namedetails"] = json!(names);
    result["extratags"] = json!(tags);
    result
}

#[cfg(test)]
mod tests;
