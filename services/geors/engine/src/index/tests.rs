use super::boundary::{complete, polygon, way};
use super::*;
use regol::{FeatureType::*, Geometry, Point, Polygon, source::MappedFile};
use std::{env, fs::File};

#[test]
fn typed_keys_never_alias() {
    let keys = [Node, Way, Relation].map(|kind| key(FeatureId { kind, id: 42 }).unwrap());
    assert_ne!(keys[0], keys[1]);
    assert_ne!(keys[1], keys[2]);
    assert_ne!(keys[0], keys[2]);
    assert_eq!(
        key(FeatureId {
            kind: Node,
            id: (1 << 62) + 42
        }),
        None
    );
}

#[test]
fn merged_runs_preserve_duplicate_members_and_reject_truncation() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join(MEMBERS);
    let mut members = ExternalSorter::new(temp.path(), "members", 16, false);
    for id in (1..=3000).rev() {
        members.push([id * 2, id])?;
    }
    members.push([2, 1])?;
    members.push([2, 8])?;
    Table::write(&path, members)?;
    let table = Table::open(&path)?;
    assert_eq!(table.values(2)?, [1, 1, 8]);
    assert!(table.values(3)?.is_empty());
    assert_eq!(table.values(6000)?, [3000]);
    assert!(table.values(6001)?.is_empty());
    let file = File::options().write(true).open(&path)?;
    file.set_len(file.metadata()?.len() - 16)?;
    assert!(Table::open(&path).is_err());
    Ok(())
}

fn ring(points: &[(i32, i32)]) -> Geometry {
    Geometry::Polygon(Polygon {
        exterior: points.iter().map(|&(x, y)| Point { x, y }).collect(),
        interiors: vec![],
    })
}

#[test]
fn a_closed_mainland_cannot_prove_an_island_was_kept() {
    let mainland = ring(&[(0, 0), (500, 0), (500, 500), (0, 0)]);
    let coast = way(10, "outer").unwrap();
    let island = way(20, "outer").unwrap();
    let lake = way(20, "inner").unwrap();
    let expected = [coast, island];
    assert!(!complete(&expected, &mut [coast]));
    assert!(polygon(mainland).is_some());
    assert!(complete(&expected, &mut [island, coast]));
    assert!(!complete(&expected, &mut [coast, lake]));
    assert!(!complete(&expected, &mut [coast, coast]));
    assert!(!complete(&[], &mut []));
}

#[test]
fn polygon_rejects_self_crossings_and_empty_exteriors() {
    assert!(polygon(ring(&[(0, 0), (500, 500), (500, 0), (0, 500), (0, 0)])).is_none());
    assert!(polygon(ring(&[(0, 0), (500, 0), (500, 500), (0, 500)])).is_none());
    assert!(polygon(Geometry::MultiPolygon(vec![])).is_none());
    assert!(polygon(ring(&[(0, 0), (500, 0), (500, 500), (0, 0)])).is_some());
}

// Geofabrik Liechtenstein 2026-12-18 and the GOL built from it by regol-server.
#[test]
#[ignore = "requires LI_GOL and LI_PBF"]
fn liechtenstein() -> Result<()> {
    let file = File::open(env::var("LI_GOL")?)?;
    // SAFETY: the fixture is an immutable build output for the whole test.
    let gol = Gol::new(unsafe { MappedFile::from_immutable_file(&file)? })?;
    let temp = tempfile::tempdir()?;
    build(&gol, Path::new(&env::var("LI_PBF")?), temp.path())?;
    let index = Index::open(temp.path())?;
    let lookup = |kind, id| index.lookup(&gol, FeatureId { kind, id }, true);
    let school = lookup(Node, 280027006)?.unwrap();
    assert_eq!(school.tags["wikidata"], "Q106908575");
    assert_eq!(school.tags["addr:housenumber"], "24");
    assert!((school.lon - 9.526155).abs() < 1e-7 && (school.lat - 47.1076923).abs() < 1e-7);
    assert!(lookup(Way, 280027006)?.is_none());
    assert!(lookup(Relation, 999999999)?.is_none());
    let parking = lookup(Way, 25208907)?.unwrap();
    assert_eq!(parking.tags["name"], "Parkplatz Rheinpark Stadion");
    assert_eq!(parking.geometry.unwrap()["type"], "Polygon");
    let country = lookup(Relation, 1155955)?.unwrap();
    assert_eq!(country.tags["name"], "Liechtenstein");
    assert_eq!(country.geometry.unwrap()["type"], "Polygon");
    assert!(
        country.bbox[0] < school.lon
            && country.bbox[1] < school.lat
            && country.bbox[2] > school.lon
            && country.bbox[3] > school.lat
    );
    let clipped = lookup(Relation, 16239)?.unwrap();
    assert_eq!(clipped.tags["name"], "Österreich");
    assert!(clipped.geometry.is_none());
    assert!(!clipped.tags.contains_key("geodesk:missing_members"));
    let hits = nearby(
        &gol,
        school.lat,
        school.lon,
        &[
            ("amenity".into(), "missing".into()),
            ("wikidata".into(), "Q106908575".into()),
        ],
    )?;
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["id"], 280027006);
    assert_eq!(hits[0]["type"], "node");
    let filters = [("name".into(), "Parkplatz Rheinpark Stadion".into())];
    let ways = nearby(&gol, parking.lat, parking.lon, &filters)?;
    let target = ways.iter().find(|item| item["id"] == 25208907).unwrap();
    assert_eq!(target["type"], "way");
    assert_eq!(target["center"]["lat"], parking.lat);
    assert!(
        nearby(&gol, parking.lat + 0.00201, parking.lon, &filters)?
            .iter()
            .all(|item| item["id"] != 25208907)
    );

    // Keep the entire valid country polygon in the GOL, but make the source
    // require one extra outer way, as if a separate island was clipped.
    let mut members = ExternalSorter::new(temp.path(), "mutated", 16, false);
    for part in index.members.values(1155955)? {
        members.push([1155955, part])?;
    }
    members.push([1155955, way(1, "outer").unwrap()])?;
    let path = temp.path().join("extra-island");
    Table::write(&path, members)?;
    let clipped = Index {
        members: Table::open(&path)?,
        ..index
    };
    let id = FeatureId {
        kind: Relation,
        id: 1155955,
    };
    let result = clipped.lookup(&gol, id, true)?.unwrap();
    assert_eq!(result.tags["name"], "Liechtenstein");
    assert!(result.geometry.is_none());
    Ok(())
}
