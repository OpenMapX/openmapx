//! Two immutable sorted tables. A typed ID locates one point in a feature's
//! bounds. A relation ID retrieves the source way IDs and roles, including
//! references which the GOL builder could not resolve in a clipped extract.

mod boundary;
#[cfg(test)]
mod tests;

use crate::{Gol, snapshot::require_space};
use anyhow::{Result, ensure};
use geors_core::extsort::{ExternalSorter, buffer_bytes};
use regol::{
    Bounds, Feature, FeatureId, FeatureType, Latitude, LonLat, Longitude, Point,
    source::MappedFile, units::angle::degree,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{BufWriter, Read, Seek, Write},
    os::unix::fs::FileExt,
    path::Path,
};

const LOCATOR: &str = "locator.bin";
const MEMBERS: &str = "members.bin";
type Record = [u64; 2];
type ObjectRef<'a> = Feature<'a, MappedFile>;

struct Table {
    file: File,
    count: u64,
}

// One run may be spilled on push, then the merged output coexists with all
// runs. Budget for both without double-counting files already on disk.
fn push_record(dir: &Path, sorter: &mut ExternalSorter<Record>, record: Record) -> Result<()> {
    let count = sorter.pushed() + 1;
    let run_rows = (buffer_bytes() / size_of::<Record>()) as u64;
    if count.is_multiple_of(run_rows) {
        require_space(
            dir,
            (count + run_rows).saturating_mul(size_of::<Record>() as u64),
        )?;
    }
    sorter.push(record)?;
    Ok(())
}

impl Table {
    fn write(path: &Path, sorter: ExternalSorter<Record>) -> Result<()> {
        let bytes = sorter.pushed().saturating_mul(size_of::<Record>() as u64);
        let run = buffer_bytes() as u64;
        let final_spill = if bytes >= run { bytes % run } else { 0 };
        require_space(
            path.parent().unwrap(),
            bytes.saturating_add(final_spill).saturating_add(8),
        )?;
        let mut out = BufWriter::new(File::create_new(path)?);
        let mut sorted = sorter.finish()?;
        // Record the final row count to detect even whole-row truncations
        // when reopening an already prepared generation.
        let mut count = 0_u64;
        out.write_all(&u64::MAX.to_le_bytes())?;
        while let Some([key, value]) = sorted.next_record()? {
            out.write_all(&key.to_le_bytes())?;
            out.write_all(&value.to_le_bytes())?;
            count += 1;
        }
        out.rewind()?;
        out.write_all(&count.to_le_bytes())?;
        out.flush()?;
        Ok(())
    }

    fn open(path: &Path) -> Result<Self> {
        let mut file = File::open(path)?;
        let metadata = file.metadata()?;
        let mut header = [0; 8];
        file.read_exact(&mut header)?;
        let count = u64::from_le_bytes(header);
        ensure!(
            metadata.is_file() && count.checked_mul(16) == Some(metadata.len() - 8),
            "invalid index {}",
            path.display()
        );
        Ok(Self { file, count })
    }

    // Positional reads let concurrent lookups share the same open files.
    fn read(&self, row: u64) -> Result<Record> {
        let mut bytes = [0; 16];
        self.file.read_exact_at(&mut bytes, 8 + row * 16)?;
        Ok([
            u64::from_le_bytes(bytes[..8].try_into()?),
            u64::from_le_bytes(bytes[8..].try_into()?),
        ])
    }

    fn values(&self, key: u64) -> Result<Vec<u64>> {
        let (mut lo, mut hi) = (0, self.count);
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if self.read(mid)?[0] < key {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let mut values = Vec::new();
        for row in lo..self.count {
            let [found, value] = self.read(row)?;
            if found != key {
                break;
            }
            values.push(value);
        }
        Ok(values)
    }
}

fn key(id: FeatureId) -> Option<u64> {
    (id.id < 1 << 62).then_some((id.id << 2) | id.kind as u64)
}

pub fn build(gol: &Gol, pbf: &Path, dir: &Path) -> Result<()> {
    let mut locators = ExternalSorter::new(dir, "locator", buffer_bytes(), true);
    for feature in gol.features() {
        let feature = feature?;
        let Some(key) = key(feature.id()) else {
            continue;
        };
        // Direct GOL retrieval tests bounding box intersection. Unlike
        // geometry filtering, this does not need a point on the feature.
        let Point { x, y } = feature.bounds()?.min;
        push_record(
            dir,
            &mut locators,
            [key, ((x as u32 as u64) << 32) | y as u32 as u64],
        )?;
    }
    Table::write(&dir.join(LOCATOR), locators)?;
    boundary::build(pbf, dir)
}

pub struct Index {
    locator: Table,
    members: Table,
}

pub struct Object {
    pub tags: BTreeMap<String, String>,
    pub lon: f64,
    pub lat: f64,
    pub bbox: [f64; 4],
    pub geometry: Option<Value>,
}

impl Index {
    pub fn open(dir: &Path) -> Result<Self> {
        Ok(Self {
            locator: Table::open(&dir.join(LOCATOR))?,
            members: Table::open(&dir.join(MEMBERS))?,
        })
    }

    pub fn lookup(&self, gol: &Gol, id: FeatureId, polygon: bool) -> Result<Option<Object>> {
        let Some(key) = key(id) else { return Ok(None) };
        let values = self.locator.values(key)?;
        let &[point] = values.as_slice() else {
            return Ok(None);
        };
        let corner = Point {
            x: (point >> 32) as i32,
            y: point as i32,
        };
        let window = Bounds {
            min: corner,
            max: corner,
        };
        let Some(feature) = gol.feature_set().in_bounds(window).get(id)? else {
            return Ok(None);
        };
        ensure!(feature.id() == id, "wrong feature returned for {id}");
        let mut object = describe(feature)?;
        if polygon && feature.is_area() {
            object.geometry = boundary::checked(&self.members, feature)?;
        }
        Ok(Some(object))
    }
}

fn coordinates(point: Point) -> [f64; 2] {
    let p = point.lon_lat();
    [p.longitude.get::<degree>(), p.latitude.get::<degree>()]
}

fn describe(feature: ObjectRef<'_>) -> Result<Object> {
    let bounds = feature.bounds()?;
    let [west, south] = coordinates(bounds.min);
    let [east, north] = coordinates(bounds.max);
    let mut tags = BTreeMap::new();
    for tag in feature.tags()? {
        let tag = tag?;
        // Match regol-server's exclusion of builder annotations.
        if !tag.key.starts_with("geodesk:") {
            tags.insert(tag.key.into_owned(), tag.value.to_string());
        }
    }
    Ok(Object {
        tags,
        lon: west.midpoint(east),
        lat: south.midpoint(north),
        bbox: [west, south, east, north],
        geometry: None,
    })
}

pub fn nearby(gol: &Gol, lat: f64, lon: f64, filters: &[(String, String)]) -> Result<Vec<Value>> {
    const RADIUS: f64 = 0.002;
    let corner = |offset: f64| -> Result<LonLat> {
        Ok(LonLat {
            latitude: Latitude::new::<degree>((lat + offset).clamp(-90., 90.))?,
            longitude: Longitude::new::<degree>((lon + offset).clamp(-180., 180.))?,
        })
    };
    let bounds = Bounds::from_lon_lat(corner(-RADIUS)?, corner(RADIUS)?)?;
    let mut hits = Vec::new();
    for feature in gol.in_bounds(bounds) {
        let feature = feature?;
        if feature.kind() == FeatureType::Relation {
            continue;
        }
        let object = describe(feature)?;
        // A way can intersect the window even when its center is far away.
        if (object.lat - lat).abs() > RADIUS
            || (object.lon - lon).abs() > RADIUS
            || !filters.iter().any(|(k, v)| object.tags.get(k) == Some(v))
        {
            continue;
        }
        let Object { tags, lat, lon, .. } = object;
        let id = feature.id().id;
        hits.push(if feature.kind() == FeatureType::Node {
            json!({"type":"node","id":id,"lat":lat,"lon":lon,"tags":tags})
        } else {
            json!({"type":"way","id":id,"center":{"lat":lat,"lon":lon},"tags":tags})
        });
        if hits.len() == 10 {
            break;
        }
    }
    Ok(hits)
}
