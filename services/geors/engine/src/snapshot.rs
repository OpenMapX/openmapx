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
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

// The active pair and previous sort runs already reduce f_bavail.
pub fn require_space(path: &Path, pending: u64) -> Result<()> {
    let fs = rustix::fs::statvfs(path).context("checking geors free space")?;
    let available = fs.f_bavail.saturating_mul(fs.f_frsize);
    let required = pending.saturating_add(1 << 30);
    ensure!(
        available >= required,
        "insufficient geors free space on {}: {available} bytes available, {required} required",
        path.display()
    );
    Ok(())
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
struct Source {
    dev: u64,
    ino: u64,
    size: u64,
    mtime_ns: i64,
}

impl Source {
    fn of(file: &File) -> Result<Self> {
        let m = file.metadata()?;
        ensure!(m.is_file(), "expected a regular file");
        Ok(Self {
            dev: m.dev(),
            ino: m.ino(),
            size: m.len(),
            mtime_ns: m
                .mtime()
                .saturating_mul(1_000_000_000)
                .saturating_add(m.mtime_nsec()),
        })
    }

    fn check(&self, file: &File) -> Result<()> {
        ensure!(
            self == &Self::of(file)?,
            "regol has not published the current input"
        );
        Ok(())
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
struct Published {
    source: Source,
    gol: String,
    built_at: String,
    fingerprint: String,
}

const PAIR_SUFFIX_LEN: usize = 6;
fn pair_directory(name: &str) -> bool {
    name.strip_prefix("pair-").is_some_and(|suffix| {
        suffix.len() == PAIR_SUFFIX_LEN && suffix.bytes().all(|c| c.is_ascii_alphanumeric())
    })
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

#[derive(Clone, Deserialize, Serialize, PartialEq, Debug)]
pub struct Generation {
    published: Published,
    library: Source,
    country: Option<String>,
    engine: String,
}

pub struct Snapshot {
    pub geo: geors::Geocoder,
    pub gol: Gol,
    pub index: index::Index,
    generation: Generation,
    pub dir: PathBuf,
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
    pub async fn poll(self: &Arc<Self>) -> Result<Generation> {
        let inputs = self.clone();
        tokio::task::spawn_blocking(move || inputs.read()).await?
    }

    pub async fn wait_for_poll(
        self: &Arc<Self>,
        delay: Duration,
        attempted: Option<Generation>,
        failed: bool,
    ) -> Duration {
        const POLL: Duration = Duration::from_secs(30);
        let delay = if failed {
            (delay * 2).min(Duration::from_secs(900))
        } else {
            POLL
        };
        let mut remaining = delay;
        loop {
            tokio::time::sleep(POLL).await;
            remaining -= POLL;
            if remaining.is_zero() {
                return delay;
            }
            // Only metadata is polled during backoff. A newly published pair
            // should not pay the penalty for the input it replaced.
            if let Ok(live) = self.poll().await
                && Some(&live) != attempted.as_ref()
            {
                return POLL;
            }
        }
    }

    fn read(&self) -> Result<Generation> {
        let published: Published =
            serde_json::from_reader(regular(&self.regol.join("state.json"))?)?;
        ensure!(safe_name(&published.gol), "invalid GOL filename");
        published.source.check(&regular(&self.pbf)?)?;
        Ok(Generation {
            library: Source::of(&regular(&self.regol.join(&published.gol))?)?,
            published,
            country: self.country.clone(),
            engine: self.engine.clone(),
        })
    }

    fn library(&self, generation: &Generation) -> Result<Gol> {
        ensure!(safe_name(&generation.published.gol), "invalid GOL filename");
        let file = regular(&self.regol.join(&generation.published.gol))?;
        ensure!(
            generation.library == Source::of(&file)?,
            "regol library replaced"
        );
        // SAFETY: regol-server publishes immutable files by replacement. Open mappings
        // survive unlink and the container has only a read-only mount of the directory.
        Gol::new(unsafe { regol::source::MappedFile::from_immutable_file(&file)? })
            .map_err(Into::into)
    }

    // A restart can land between the PBF relink and Regol's next publication.
    // Reopen only the exact library that supplied the saved indexes.
    pub fn restore(&self) -> Result<Option<Snapshot>> {
        let pointer = self.data.join("current");
        let active = match fs::read_to_string(pointer) {
            Ok(name) => {
                ensure!(pair_directory(&name), "invalid pair pointer");
                Some(self.data.join(name))
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => return Err(err.into()),
        };
        if let Err(e) = self.clean(active.as_deref()) {
            eprintln!("Cannot remove interrupted build: {e:#}");
        }
        let Some(dir) = active else { return Ok(None) };
        ensure!(dir.symlink_metadata()?.is_dir(), "invalid pair directory");
        let generation: Generation =
            serde_json::from_reader(regular(&dir.join("generation.json"))?)?;
        ensure!(
            generation.country == self.country && generation.engine == self.engine,
            "geors configuration or engine changed"
        );
        let gol = self.library(&generation)?;
        self.open(generation, &dir, gol).map(Some)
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
        generation: Generation,
    ) -> Result<Option<Snapshot>> {
        if current.is_some_and(|s| s.generation == generation) {
            return Ok(None);
        }
        // A refresh may take hours while requests still use the previous pair.
        stale.store(true, Ordering::Release);
        let gol = self.library(&generation)?;
        // Allow twice the compressed input for partitions and as much again
        // for ingest scratch. This is an estimate, not a filesystem reservation.
        require_space(
            &self.data,
            generation.published.source.size.saturating_mul(4),
        )?;
        let pointer = self.data.join("current");
        let temp = tempfile::Builder::new()
            .prefix("pair-")
            .rand_bytes(PAIR_SUFFIX_LEN)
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
        ensure!(
            snapshot.generation == self.read()?,
            "input changed during preparation"
        );
        let mut next = tempfile::NamedTempFile::new_in(&self.data)?;
        next.write_all(dir.file_name().unwrap().as_encoded_bytes())?;
        next.as_file().sync_all()?;
        next.persist(pointer)?;
        let _ = temp.keep();
        Ok(Some(snapshot))
    }

    // Only the service writes to this directory. In-flight readers have open
    // mappings and descriptors, so deleting retired paths cannot retarget them.
    pub fn clean(&self, active: Option<&Path>) -> Result<()> {
        for entry in fs::read_dir(&self.data)? {
            let entry = entry?;
            if entry.file_name().to_str().is_some_and(pair_directory)
                && Some(entry.path().as_path()) != active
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
    use crate::Service;

    fn fixture(root: &Path) -> Result<Inputs> {
        let inputs = Inputs {
            regol: root.join("regol"),
            pbf: root.join("input.osm.pbf"),
            data: root.join("data"),
            country: Some("DE".into()),
            engine: "example".into(),
        };
        fs::create_dir(&inputs.regol)?;
        fs::create_dir(&inputs.data)?;
        // Uncompressed OSM PBF with one synthetic node, place=village and name=Brook.
        fs::write(
            &inputs.pbf,
            b"\0\0\0\r\n\tOSMHeader\x18\x12\n\x10\"\x0eOsmSchema-V0.6\
            \0\0\0\x0b\n\x07OSMData\x185\n3\n\x1f\n\0\n\x05place\n\x07village\n\x04name\n\x05Brook\
            \x12\x10\n\x0e\x08\x02\x12\x02\x01\x03\x1a\x02\x02\x04@\x02H\x02",
        )?;
        let published = Published {
            source: Source::of(&regular(&inputs.pbf)?)?,
            gol: "osm-a.gol".into(),
            built_at: "2026-01-01".into(),
            fingerprint: "example".into(),
        };
        regol::build::build_pbf(&inputs.pbf, inputs.regol.join(&published.gol))?;
        fs::write(
            inputs.regol.join("state.json"),
            serde_json::to_vec(&published)?,
        )?;
        Ok(inputs)
    }

    fn service() -> Service {
        Service {
            current: Default::default(),
            stale: AtomicBool::new(false),
            slots: Arc::new(tokio::sync::Semaphore::new(1)),
        }
    }

    #[test]
    fn restart_during_relink_keeps_only_the_verified_pair() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut inputs = fixture(root.path())?;
        service().refresh(&inputs, inputs.read())?;
        fs::rename(&inputs.pbf, root.path().join("old.pbf"))?;
        fs::write(&inputs.pbf, b"new extract")?;
        let restarted = service();
        assert!(restarted.refresh(&inputs, inputs.read()).is_err());
        let pair = restarted.current.load_full().expect("retained pair");
        assert_eq!(pair.name(), "osm-a.gol");
        assert!(restarted.stale.load(Ordering::Acquire));

        inputs.country = Some("FR".into());
        let changed = service();
        assert!(changed.refresh(&inputs, inputs.read()).is_err());
        assert!(changed.current.load_full().is_none());
        inputs.country = Some("DE".into());
        let gol = inputs.regol.join("osm-a.gol");
        fs::rename(&gol, inputs.regol.join("replaced"))?;
        fs::copy(inputs.regol.join("replaced"), gol)?;
        let replaced = service();
        assert!(replaced.refresh(&inputs, inputs.read()).is_err());
        assert!(replaced.current.load_full().is_none());
        Ok(())
    }

    #[test]
    fn interrupted_build_is_reclaimed_before_another_attempt() -> Result<()> {
        let root = tempfile::tempdir()?;
        let inputs = fixture(root.path())?;
        service().refresh(&inputs, inputs.read())?;
        let current = fs::read_to_string(inputs.data.join("current"))?;
        let orphan = inputs.data.join("pair-ABC123");
        let backup = inputs.data.join("pair-backup-2026");
        fs::create_dir(&backup)?;
        fs::create_dir(&orphan)?;
        fs::write(orphan.join("locator.run0"), b"partial sort")?;
        fs::remove_file(&inputs.pbf)?;
        assert!(service().refresh(&inputs, inputs.read()).is_err());
        assert!(!orphan.exists());
        assert!(backup.is_dir());
        assert!(inputs.data.join(current).is_dir());
        Ok(())
    }

    #[test]
    #[ignore = "requires an empty filesystem with under 1 GiB available at LOW_SPACE_DIR"]
    fn low_space_blocks_import_and_lookup_sorts() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut inputs = fixture(root.path())?;
        let data = tempfile::tempdir_in(std::env::var("LOW_SPACE_DIR")?)?;
        inputs.data = data.path().to_owned();
        let err = service()
            .refresh(&inputs, inputs.read())
            .expect_err("insufficient import space");
        assert!(err.to_string().contains("free space"), "{err:#}");
        assert_eq!(fs::read_dir(data.path())?.count(), 0);

        let gol = inputs.library(&inputs.read()?)?;
        let err =
            index::build(&gol, &inputs.pbf, data.path()).expect_err("insufficient sort space");
        assert!(err.to_string().contains("free space"), "{err:#}");
        Ok(())
    }

    #[tokio::test(start_paused = true)]
    async fn repeated_failures_back_off_until_a_changed_input_or_success() -> Result<()> {
        use tokio::time::Instant;
        let root = tempfile::tempdir()?;
        let inputs = Arc::new(fixture(root.path())?);
        let mut delay = Duration::from_secs(30);
        for seconds in [60, 120, 240, 480, 900, 900] {
            let start = Instant::now();
            let attempted = inputs.read().ok();
            delay = inputs.wait_for_poll(delay, attempted, true).await;
            assert_eq!(start.elapsed(), Duration::from_secs(seconds));
        }
        let start = Instant::now();
        delay = inputs.wait_for_poll(delay, None, true).await;
        assert_eq!(start.elapsed(), Duration::from_secs(30));
        let start = Instant::now();
        delay = inputs.wait_for_poll(delay, inputs.read().ok(), true).await;
        assert_eq!(start.elapsed(), Duration::from_secs(60));
        let start = Instant::now();
        inputs.wait_for_poll(delay, inputs.read().ok(), false).await;
        assert_eq!(start.elapsed(), Duration::from_secs(30));
        Ok(())
    }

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
