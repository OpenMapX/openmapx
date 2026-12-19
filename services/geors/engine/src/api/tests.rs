use super::*;

fn synthetic() -> Place {
    serde_json::from_value(json!({
        "osm_type":"W", "osm_id":7, "osm_key":"addr:interpolation", "osm_value":"odd",
        "layer":"house", "housenumber":"27", "street":"Städtle",
        "center":{"lon":9.51,"lat":47.14}, "importance":0.1
    }))
    .unwrap()
}

fn way() -> Object {
    Object {
        tags: [("addr:interpolation".into(), "odd".into())].into(),
        lon: 9.5,
        lat: 47.1,
        bbox: [9.49, 47.0, 9.52, 47.2],
        geometry: None,
    }
}

const WAY: FeatureId = FeatureId {
    kind: FeatureType::Way,
    id: 7,
};

#[test]
fn interpolated_house_keeps_its_point_and_number_only_on_geocoded_hits() {
    let place = synthetic();
    let hit = Some((&place, Address::default()));
    let mut line_tags = way();
    line_tags
        .tags
        .insert("addr:housenumber".into(), "1-51".into());
    line_tags.tags.insert("name".into(), "Parcel".into());
    let house = project(WAY, Some(line_tags), hit.clone(), "de", false);
    assert_eq!(house["interpolated"], true);
    assert_eq!(house["lat"], "47.14");
    assert_eq!(house["lon"], "9.51");
    assert_eq!(house["address"]["house_number"], "27");
    assert_eq!(house["address"]["road"], "Städtle");
    assert_eq!(house["category"], "place");
    assert_eq!(house["type"], "house");
    assert_eq!(house["display_name"], "Städtle 27");
    let line = project(WAY, Some(way()), hit, "de", true);
    assert!(line.get("interpolated").is_none());
    assert!(line["address"].get("house_number").is_none());
    assert_eq!(line["lon"], "9.5");
}

#[test]
fn search_keeps_the_ranked_point_and_uses_the_objects_wikidata_id() {
    let mut place = synthetic();
    place.layer = Layer::Poi;
    place.osm_key = "amenity".into();
    place.osm_value = "school".into();
    let mut object = way();
    object.tags = [
        ("name".into(), "Schule".into()),
        ("name:en".into(), "School".into()),
        ("wikidata".into(), "Q106908575".into()),
    ]
    .into();
    let hit = project(
        WAY,
        Some(object),
        Some((&place, Address::default())),
        "en",
        false,
    );
    assert_eq!(hit["extratags"]["wikidata"], "Q106908575");
    assert_eq!(hit["lat"], "47.14");
    assert_eq!(hit["lon"], "9.51");
    assert_eq!(hit["name"], "School");
    assert!(hit.get("interpolated").is_none());
}

#[test]
fn exact_tags_win_and_a_merged_or_wrong_type_hit_cannot_supply_an_address() {
    let mut object = way();
    object.tags = [
        ("name".into(), "Hauptstraße".into()),
        ("name:en".into(), "Main Street".into()),
        ("highway".into(), "tertiary".into()),
        ("wikidata".into(), "Q9".into()),
    ]
    .into();
    for (kind, number) in [(OsmType::Node, 7), (OsmType::Way, 8)] {
        let mut place = synthetic();
        place.osm_id = number;
        place.osm_type = kind;
        place.osm_key = "building".into();
        place.name = Some("Wrong".into());
        let details = project(
            WAY,
            Some(Object {
                tags: object.tags.clone(),
                ..way()
            }),
            Some((&place, Address::default())),
            "en",
            true,
        );
        assert_eq!(details["osm_type"], "way");
        assert_eq!(details["osm_id"], 7);
        assert_eq!(details["name"], "Main Street");
        assert_eq!(details["namedetails"]["name"], "Hauptstraße");
        assert_eq!(details["extratags"]["wikidata"], "Q9");
        assert_eq!(
            details["boundingbox"],
            json!(["47", "47.2", "9.49", "9.52"])
        );
        assert_eq!(details["category"], "highway");
        assert!(details["address"].get("house_number").is_none());
    }
}

#[test]
fn city_and_country_lookups_use_containment_and_return_the_area_itself() {
    assert_eq!(area_layer("3").unwrap(), Some(Layer::Country));
    assert_eq!(area_layer("10").unwrap(), Some(Layer::City));
    assert_eq!(area_layer("18").unwrap(), None);
    assert!(area_layer("foo").is_err());
    let mut place = synthetic();
    place.layer = Layer::City;
    place.osm_key = "place".into();
    place.osm_value = "town".into();
    place.name = Some("Vaduz".into());
    place.housenumber = None;
    let address = Address {
        country_code: "LI".into(),
        ..Address::default()
    };
    let city = project(WAY, None, Some((&place, address)), "de", false);
    assert_eq!(city["address"]["city"], "Vaduz");
    assert_eq!(city["address"]["country_code"], "li");
}

#[test]
fn both_viewbox_orders_work_and_invalid_requests_are_client_errors() {
    for bounds in ["9,47,10,48", "9,48,10,47"] {
        assert_eq!(viewbox(bounds).unwrap(), BBox::new(9., 47., 10., 48.));
    }
    for bad in ["9,47,10", "9,NaN,10,48", "9,47,10,48,99"] {
        assert!(viewbox(bad).unwrap_err().is::<BadRequest>());
    }
    for bad in ["N0", "W-4", "R2,N3", "P3", "W+1", "💥"] {
        assert!(osm_id(bad).unwrap_err().is::<BadRequest>());
    }
    assert_eq!(osm_id("W7").unwrap(), WAY);
    for bad in ["[]", r#"[["","bank"]]"#, r#"[["amenity"]]"#] {
        assert!(filters(bad).unwrap_err().is::<BadRequest>());
    }
}

#[test]
fn country_relation_retains_its_iso_code_when_geors_indexes_the_label_node() {
    let mut relation = way();
    relation.tags = [
        ("boundary".into(), "administrative".into()),
        ("admin_level".into(), "2".into()),
        ("name".into(), "Liechtenstein".into()),
        ("ISO3166-1".into(), "LI".into()),
    ]
    .into();
    let id = FeatureId {
        kind: FeatureType::Relation,
        id: 1155955,
    };
    let row = project(id, Some(relation), None, "en", true);
    assert_eq!(row["address"]["country_code"], "li");
    assert_eq!(row["address"]["country"], "Liechtenstein");
}
