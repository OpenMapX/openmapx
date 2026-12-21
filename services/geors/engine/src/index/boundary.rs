use super::{MEMBERS, ObjectRef, Table, coordinates};
use anyhow::Result;
use geo::{
    LineString, MultiPolygon, Polygon, Validation,
    orient::{Direction, Orient},
};
use geors_core::extsort::{ExternalSorter, buffer_bytes};
use osmpbf::{BlobDecode, BlobReader, Element, RelMemberType};
use regol::{FeatureType, Geometry, Point};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{BufReader, Seek},
    path::Path,
};

// Keep empty roles distinct even though regol assembles them as outer.
// Zero marks an unsupported source member, never a valid way.
pub(super) fn way(id: u64, role: &str) -> Option<u64> {
    if id == 0 || id >= 1 << 62 {
        return None;
    }
    let role = match role {
        "outer" => 0,
        "inner" => 1,
        "" => 2,
        _ => return None,
    };
    Some((id << 2) | role)
}

pub(super) fn build(pbf: &Path, dir: &Path) -> Result<()> {
    // Do not deduplicate. A duplicate way can mask a missing one in counts.
    let mut members = ExternalSorter::new(dir, "members", buffer_bytes(), false);
    let mut input = File::open(pbf)?;
    // macOS /dev/fd opens can share the previous importer's file position.
    input.rewind()?;
    for blob in BlobReader::new(BufReader::new(input)) {
        let blob = blob?;
        let BlobDecode::OsmData(block) = blob.decode()? else {
            continue;
        };
        for element in block.elements() {
            let Element::Relation(relation) = element else {
                continue;
            };
            if !relation.tags().any(|tag| {
                matches!(
                    tag,
                    ("type", "boundary" | "multipolygon") | ("boundary", "administrative")
                )
            }) {
                continue;
            }
            for member in relation.members() {
                let role = member.role()?;
                let part = match member.member_type {
                    RelMemberType::Way => way(member.member_id as u64, role),
                    _ if matches!(role, "outer" | "inner") => None,
                    RelMemberType::Relation if role.is_empty() => None,
                    _ => continue,
                };
                super::push_record(dir, &mut members, [relation.id() as u64, part.unwrap_or(0)])?;
            }
        }
    }
    Table::write(&dir.join(MEMBERS), members)
}

pub(super) fn complete(source: &[u64], actual: &mut [u64]) -> bool {
    actual.sort_unstable();
    !source.is_empty() && source == actual
}

pub(super) fn checked(members: &Table, feature: ObjectRef<'_>) -> Result<Option<Value>> {
    if feature.kind() == FeatureType::Relation {
        let expected = members.values(feature.id().id)?;
        let mut actual = Vec::new();
        for member in feature.members()? {
            let member = member?;
            if member.feature.kind() == FeatureType::Way {
                let Some(part) = way(member.feature.id().id, &member.role) else {
                    return Ok(None);
                };
                actual.push(part);
            }
        }
        if !complete(&expected, &mut actual) {
            return Ok(None);
        }
    }
    match feature.geometry() {
        Ok(geometry) => Ok(polygon(geometry)),
        Err(regol::Error::Geometry(_) | regol::Error::Limit(_)) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn ring(points: Vec<Point>) -> Option<LineString> {
    // geo::Polygon closes open rings automatically. Never repair source data.
    if points.len() < 4 || points.first() != points.last() {
        return None;
    }
    Some(points.into_iter().map(coordinates).collect())
}

fn component(poly: regol::Polygon) -> Option<Polygon> {
    Some(Polygon::new(
        ring(poly.exterior)?,
        poly.interiors
            .into_iter()
            .map(ring)
            .collect::<Option<_>>()?,
    ))
}

fn rings(poly: Polygon) -> Vec<Vec<[f64; 2]>> {
    let (outer, inner) = poly.into_inner();
    std::iter::once(outer)
        .chain(inner)
        .map(|line| line.into_iter().map(|coord| [coord.x, coord.y]).collect())
        .collect()
}

pub(super) fn polygon(geometry: Geometry) -> Option<Value> {
    let polygons = match geometry {
        Geometry::Polygon(poly) => vec![poly],
        Geometry::MultiPolygon(polys) if !polys.is_empty() => polys,
        _ => return None,
    };
    let shape = MultiPolygon(polygons.into_iter().map(component).collect::<Option<_>>()?);
    if !shape.is_valid() {
        return None;
    }
    let mut parts = shape.orient(Direction::Default).into_iter().map(rings);
    if parts.len() == 1 {
        Some(json!({"type":"Polygon","coordinates":parts.next()?}))
    } else {
        Some(json!({"type":"MultiPolygon","coordinates":parts.collect::<Vec<_>>()}))
    }
}
