//! Pair the same immutable input and GOL for the entire lifetime of a request.
use crate::{Gol, index};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::Write,
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, symlink},
    },
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

#[derive(Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
struct Source {
    dev: u64,
    ino: u64,
    size: u64,
    mtime_ns: i64,
}

impl Source {
    fn check(&self, file: &File) -> Result<()> {
        let m = file.metadata()?;
        ensure!(
            m.is_file()
                && self.dev == m.dev()
                && self.ino == m.ino()
                && self.size == m.len()
                && self.mtime_ns
                    == m.mtime()
                        .saturating_mul(1_000_000_000)
                        .saturating_add(m.mtime_nsec()),
            "regol has not published the current input"
        );
        Ok(())
    }
}

#[derive(Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
struct Published {
    source: Source,
    gol: String,
    built_at: String,
    fingerprint: String,
}

fn safe_name(name: &str) -> bool {
    name.starts_with("osm-")
        && name.ends_with(".gol")
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'.')
}

fn regular(path: &Path) -> Result<File> {
    ensure!(
        path.symlink_metadata()?.is_file(),
        "expected a regular file"
    );
    Ok(File::open(path)?)
}

#[derive(Deserialize, Serialize, PartialEq, Debug)]
struct Generation {
    published: Published,
    country: Option<String>,
    engine: String,
}

pub struct Snapshot {
    pub geo: geors::Geocoder,
    pub gol: Gol,
    pub index: index::Index,
    generation: Generation,
    dir: PathBuf,
}

impl Snapshot {
    pub fn name(&self) -> &str {
        &self.generation.published.gol
    }
}

pub struct Inputs {
    pub regol: PathBuf,
    pub pbf: PathBuf,
    pub data: PathBuf,
    pub country: Option<String>,
    pub engine: String,
}

impl Inputs {
    fn read(&self) -> Result<Generation> {
        let published: Published =
            serde_json::from_reader(regular(&self.regol.join("state.json"))?)?;
        ensure!(safe_name(&published.gol), "invalid GOL filename");
        published.source.check(&regular(&self.pbf)?)?;
        Ok(Generation {
            published,
            country: self.country.clone(),
            engine: self.engine.clone(),
        })
    }

    fn open(&self, generation: Generation, dir: &Path, gol: Gol) -> Result<Snapshot> {
        let geo = geors::Geocoder::open(dir.join("places"), Default::default())?;
        // geors skips a partition if its metadata has gone missing.
        let expected: Vec<String> =
            serde_json::from_slice(&fs::read(dir.join("partitions.json"))?)?;
        let mut loaded: Vec<_> = geo
            .status()
            .partitions
            .into_iter()
            .map(|p| p.name)
            .collect();
        loaded.sort_unstable();
        ensure!(
            !loaded.is_empty() && loaded == expected,
            "incomplete geors index"
        );
        let index = index::Index::open(dir)?;
        ensure!(
            generation == self.read()?,
            "input changed during preparation"
        );
        Ok(Snapshot {
            geo,
            gol,
            index,
            generation,
            dir: dir.to_owned(),
        })
    }

    pub fn refresh(
        &self,
        current: Option<&Snapshot>,
        stale: &AtomicBool,
    ) -> Result<Option<Snapshot>> {
        let generation = self.read()?;
        if current.is_some_and(|s| s.generation == generation) {
            return Ok(None);
        }
        // A refresh may take hours while requests still use the previous pair.
        stale.store(true, Ordering::Release);
        let file = regular(&self.regol.join(&generation.published.gol))?;
        // SAFETY: regol-server publishes immutable files by replacement. Open mappings
        // survive unlink and the container has only a read-only mount of the directory.
        let gol = Gol::new(unsafe { regol::source::MappedFile::from_immutable_file(&file)? })?;
        let pointer = self.data.join("current");
        if current.is_none()
            && let Ok(name) = fs::read_to_string(&pointer)
            && name.starts_with("pair-")
            && !name.contains('/')
        {
            let dir = self.data.join(name);
            if let Ok(bytes) = fs::read(dir.join("generation.json"))
                && serde_json::from_slice::<Generation>(&bytes).ok().as_ref() == Some(&generation)
            {
                match self.open(generation, &dir, gol) {
                    Ok(snapshot) => return Ok(Some(snapshot)),
                    Err(err) => {
                        eprintln!("Rebuilding unreadable geors data: {err:#}");
                        fs::remove_file(pointer)?;
                        return self.refresh(None, stale);
                    }
                }
            }
        }

        let temp = tempfile::Builder::new()
            .prefix("pair-")
            .tempdir_in(&self.data)?;
        let dir = temp.path();
        let pbf = regular(&self.pbf)?;
        generation.published.source.check(&pbf)?;
        // Both readers reopen by pathname. Keep all passes on this exact inode,
        // even if the data manager relinks the input and later restores it.
        let input = dir.join("input.osm.pbf");
        let fd = if cfg!(target_os = "linux") {
            "/proc/self/fd"
        } else {
            "/dev/fd"
        };
        symlink(format!("{fd}/{}", pbf.as_raw_fd()), &input)?;
        let options = geors::import::ImportOptions {
            default_country: self.country.clone(),
            ..Default::default()
        };
        let mut report = geors::import::import(&input, dir.join("places"), &options)
            .context("importing geors")?;
        ensure!(
            !report.partitions.is_empty(),
            "empty geors import, check the extract and default country"
        );
        index::build(&gol, &input, dir)?;
        report.partitions.sort_unstable();
        fs::write(
            dir.join("partitions.json"),
            serde_json::to_vec(&report.partitions)?,
        )?;
        fs::remove_file(input)?;
        generation.published.source.check(&pbf)?;
        fs::write(
            dir.join("generation.json"),
            serde_json::to_vec(&generation)?,
        )?;
        let snapshot = self.open(generation, dir, gol)?;
        let mut next = tempfile::NamedTempFile::new_in(&self.data)?;
        next.write_all(dir.file_name().unwrap().as_encoded_bytes())?;
        next.as_file().sync_all()?;
        next.persist(pointer)?;
        let _ = temp.keep();
        Ok(Some(snapshot))
    }

    // Only the service writes to this directory. In-flight readers have open
    // mappings and descriptors, so deleting retired paths cannot retarget them.
    pub fn clean(&self, active: &Snapshot) -> Result<()> {
        for entry in fs::read_dir(&self.data)? {
            let entry = entry?;
            if entry.file_name().as_encoded_bytes().starts_with(b"pair-")
                && entry.path() != active.dir
                && entry.file_type()?.is_dir()
            {
                fs::remove_dir_all(entry.path())?;
            }
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refuses_paths_outside_the_published_library() {
        assert!(safe_name("osm-20261217T102030Z-1.gol"));
        assert!(!safe_name("osm-../other.gol"));
        assert!(!safe_name("/tmp/other.gol"));
    }
}

#[cfg(test)]
#[test]
fn source_identity_requires_the_same_link() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let file = tempfile::tempfile_in(dir.path())?;
    let m = file.metadata()?;
    let source = Source {
        dev: m.dev(),
        ino: m.ino(),
        size: 0,
        mtime_ns: m.mtime() * 1_000_000_000 + m.mtime_nsec(),
    };
    source.check(&file)?;
    assert!(source.check(&tempfile::tempfile_in(dir.path())?).is_err());
    Ok(())
}
