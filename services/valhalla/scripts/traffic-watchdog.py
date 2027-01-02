#!/usr/bin/env python3
"""Engine-owned lease fence. No ingestion, network or source normalization."""
import contextlib
import datetime
import fcntl
import hashlib
import http.client
import http.server
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from urllib.parse import urlsplit


MAX_JOURNAL_BYTES = 64 * 1024 * 1024
JOURNAL_SETTLED_NS = 1_000_000_000
MAX_EVIDENCE_BYTES = 64 * 1024
MAX_REQUEST_BYTES = 4 * 1024 * 1024
MAX_RESPONSE_BYTES = 32 * 1024 * 1024
# The data-manager writer's TRAFFIC_LEASE_MAX_MS: a lease must outlast its
# two-minute write cadence, and none may claim more.
MAX_LEASE_MS = 300_000
MAX_PROOF_MS = 120_000
# Endpoints whose answer reads the live traffic write. A trace of a route's own
# shape reports which of its edges carried a live speed; its proof lets the
# router tie that report to the write the route itself was served from.
PROVABLE_PATHS = ("/route", "/optimized_route", "/trace_attributes")
# Settings of the valhalla-scripted entrypoint that the service manifest
# configures as SERVE_TILES and so on.
IMAGE_SETTINGS = (
    "serve_tiles",
    "build_elevation",
    "build_admins",
    "build_time_zones",
    "use_tiles_ignore_pbf",
)


def image_environment(environ):
    """The engine's environment: each upper-case setting copied to the
    lower-case name the image's entrypoint reads."""
    child_env = dict(environ)
    for name in IMAGE_SETTINGS:
        value = environ.get(name.upper())
        if value is not None:
            child_env[name] = value
    return child_env


DEFAULT_BACKEND_TIMEOUT = 45
DEFAULT_CLIENT_TIMEOUT = 10
DEFAULT_MAX_CONCURRENCY = 32
HOP_BY_HOP_HEADERS = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
}
SHA256_PATTERN = re.compile(r"^[0-9a-f]{64}$")
MAINTENANCE_FENCE = ".traffic-maintenance.json"
GENERATIONS_MANIFEST = "traffic-generations.json"
# A manifest withdrawn at an uncoordinated start, until the served tiles are hashed.
UNVERIFIED_GENERATIONS = "traffic-generations.unverified.json"
# The configuration being written into valhalla.json, until that is done.
PENDING_CONFIG = ".openmapx-valhalla.json"


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    owner = path.parent.stat()
    fd, temporary = tempfile.mkstemp(prefix=".traffic-", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as output:
            json.dump(value, output, separators=(",", ":"))
            output.flush()
            if os.geteuid() == 0:
                os.fchown(output.fileno(), owner.st_uid, owner.st_gid)
            os.fsync(output.fileno())
        os.replace(temporary, path)
        fsync_directory(path.parent)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def fsync_directory(path):
    directory = os.open(path, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def clear_offline(path):
    """Clears every live record in place, bounds-checked first; never replaces the tar.

    Called before this process launches an engine, and while it serves to clear
    a lapsed lease (see ``clear_expired``): Valhalla maps the tar, so records
    written in place reach it at once, as every data-manager write does.
    """
    path = Path(path)
    if not path.exists():
        return
    with path.open("r+b", buffering=0) as traffic:
        size = os.fstat(traffic.fileno()).st_size
        header = traffic.read(512)
        if len(header) != 512 or header[:100].split(b"\0", 1)[0] != b"index.bin":
            raise ValueError("Invalid traffic tar index")
        index_size = int(header[124:136].rstrip(b"\0 ") or b"0", 8)
        if (
            index_size <= 0
            or index_size % 16
            or index_size > MAX_JOURNAL_BYTES
            or 512 + index_size > size
        ):
            raise ValueError("Invalid traffic index bounds")
        index = traffic.read(index_size)
        minimum = 1024 + ((index_size + 511) // 512) * 512
        spans = []
        identities = set()
        for offset, tile_id, member_size in struct.iter_unpack("<QII", index):
            if (
                offset < minimum
                or offset % 512
                or member_size < 32
                or (member_size - 32) % 8
                or offset + member_size > size
                or tile_id in identities
            ):
                raise ValueError("Invalid traffic tile bounds")
            traffic.seek(offset)
            tile = traffic.read(32)
            actual_id, _, count, version, _, _ = struct.unpack("<QQIIII", tile)
            if actual_id != tile_id or count != (member_size - 32) // 8 or version != 3:
                raise ValueError("Invalid traffic tile header")
            identities.add(tile_id)
            spans.append((offset, offset + member_size))
        spans.sort()
        if any(spans[i][0] < spans[i - 1][1] for i in range(1, len(spans))):
            raise ValueError("Overlapping traffic tiles")
        # Validate ALL bounds before the first mutation. Preserve untouched no-data records.
        cleared = struct.pack("<Q", 127 | (127 << 7))
        for start, end in spans:
            for offset in range(start + 32, end, 1024 * 1024):
                traffic.seek(offset)
                block = bytearray(traffic.read(min(1024 * 1024, end - offset)))
                changed = False
                for index, (current,) in enumerate(struct.iter_unpack("<Q", block)):
                    if (current >> 28) & 255:
                        block[index * 8 : index * 8 + 8] = cleared
                        changed = True
                if changed:
                    traffic.seek(offset)
                    traffic.write(block)
        os.fsync(traffic.fileno())


_journal_lock = threading.Lock()
_journal_known = (None, None)


def journal_header(path):
    """The writer's journal with at most one entry of its edge list, which can
    name hundreds of thousands. The serving loop asks every two seconds and the
    proxy twice for each route, so an unchanged file is not parsed again. ``None``
    when it exceeds the size limit."""
    global _journal_known
    with open(path, "rb") as source, _journal_lock:
        found = os.fstat(source.fileno())
        version = (
            str(path),
            found.st_dev,
            found.st_ino,
            found.st_size,
            found.st_mtime_ns,
            found.st_ctime_ns,
        )
        if _journal_known[0] == version:
            return _journal_known[1]
        raw = source.read(MAX_JOURNAL_BYTES + 1)
        journal = json.loads(raw) if len(raw) <= MAX_JOURNAL_BYTES else None
        if isinstance(journal, dict) and isinstance(journal.get("identities"), list):
            journal["identities"] = journal["identities"][:1]
        if isinstance(journal, dict) and "partialEdgeIds" in journal:
            # Keep one lookup per write, not a scan of all edges for each leg.
            ids = journal["partialEdgeIds"]
            journal["partialEdgeIds"] = (
                frozenset(ids) if isinstance(ids, list)
                and all(type(i) is int and 0 <= i < 1 << 46 for i in ids)
                else None
            )
        # A later write within the clock's resolution would look the same.
        if time.time_ns() - found.st_mtime_ns > JOURNAL_SETTLED_NS:
            _journal_known = (version, journal)
        return journal


def lease_allows_serving(path, now_ms=None):
    return lease_state(path, now_ms) == "serve"


def lease_state(path, now_ms=None):
    """``serve`` while the journal's lease holds; ``expired`` when a well-formed
    journal's lease has lapsed (a clear of every record resolves it); ``invalid``
    for a missing, unreadable, malformed or impossible journal."""
    now_ms = time.time() * 1000 if now_ms is None else now_ms
    try:
        journal = journal_header(path)
        if journal is None:
            return "expired"  # Too large to check; a clear replaces it.
        deadline = journal["validUntil"]
        identities = journal["identities"]
        phase = journal.get("phase")
        uncertain = journal.get("uncertain", False)
        if (
            journal.get("schemaVersion") != 1
            or phase not in ("pending", "committed")
            or not isinstance(deadline, (int, float))
            or isinstance(deadline, bool)
            or not isinstance(identities, list)
            or not journal.get("graphGeneration")
            or not isinstance(uncertain, bool)
        ):
            return "invalid"
        if not (0 <= deadline <= now_ms + MAX_LEASE_MS):
            return "invalid"
        if phase == "pending":
            # An uncertain pending journal is the writer clearing every record
            # it cannot account for, after each engine start or graph change.
            # Its deadline bounds that write like any other; only an abandoned
            # one fences serving.
            return "serve" if deadline > now_ms else "expired"
        if uncertain:
            return "expired"
        return "serve" if not identities or deadline > now_ms else "expired"
    except (OSError, ValueError, TypeError, KeyError):
        return "invalid"


def clear_expired(graph_dir, state_path, journal_path, now_ms=None):
    """Clears a lapsed lease's records in place while the engine serves.

    A lease lapses whenever its writer is away longer than it lasts: a restart,
    a crash, a stalled cycle. Its records must stop applying; the engine need
    not stop. Under the writer lock, a lease renewed meanwhile is left alone;
    otherwise every record is cleared, bounds-checked first, and the state and
    journal say nothing is written. Returns ``renewed``, ``cleared``, or
    ``invalid`` for a journal a clear does not resolve (missing, malformed,
    impossible), which fences serving.
    """
    graph_dir = Path(graph_dir)
    with writer_lock(state_path):
        state = lease_state(journal_path, now_ms)
        if state == "serve":
            return "renewed"
        if state == "invalid":
            return "invalid"
        clear_offline(graph_dir / "traffic.tar")
        atomic_json(state_path, [])
        atomic_json(
            journal_path,
            {
                "schemaVersion": 1,
                "graphGeneration": "lease-expiry-clear",
                "phase": "committed",
                "validUntil": int(time.time() * 1000) + 120_000,
                "identities": [],
            },
        )
    return "cleared"


def read_json(path, maximum=MAX_EVIDENCE_BYTES):
    with open(path, "rb") as source:
        raw = source.read(maximum + 1)
    if len(raw) > maximum:
        raise ValueError("JSON evidence exceeds limit")
    return json.loads(raw)


STREET_RECEIPT = ".openmapx-pbf.json"


STREET_CANDIDATE = ".openmapx-street-boundaries.json"
CLEAN_TILES = ".traffic-clean-tiles"
CLEAN_RECEIPT = ".traffic-clean.json"
STREET_COVERAGE = ".openmapx-street-coverage.json"
MAX_BOUNDARY = 5 * 1024 * 1024


def file_digest(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def publish_street_coverage(graph, stage, inputs):
    # A missing polygon must not prevent local routing. The JSON string is
    # kept verbatim so the structural metadata and live proof hash the same
    # bytes across language runtimes, including fractional coordinates.
    try:
        candidate = graph / STREET_CANDIDATE
        if not stat.S_ISREG(candidate.lstat().st_mode):
            return
        with candidate.open("rb") as source:
            raw = source.read(MAX_BOUNDARY + 1)
        if len(raw) > MAX_BOUNDARY:
            return
        digests, polygons = json.loads(raw)
        if len(polygons) != len(inputs) or digests != [
                file_digest(stage / name) for name in sorted(inputs)]:
            return
        record = {
            "inputs": inputs,
            "artifactDigest": file_digest(graph / "valhalla_tiles.tar"),
            "boundaryDigest": hashlib.sha256(raw).hexdigest(),
            "boundaries": raw.decode("utf8"),
        }
    except (OSError, ValueError, TypeError):
        return
    atomic_json(graph / STREET_COVERAGE, record)


def street_identity(graph):
    try:
        return tuple((s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
                     for s in ((graph / name).lstat() for name in (
                         STREET_RECEIPT, STREET_COVERAGE, "valhalla_tiles.tar", "valhalla.json"))
                     if stat.S_ISREG(s.st_mode))
    except OSError:
        return None


def confirm_street_archive(graph, boot):
    # Rehash once per engine boot. File replacement during startup or
    # maintenance withdraws the proof without waiting for another probe.
    try:
        if not boot or len(boot) != 4 or boot != street_identity(graph):
            return
        record = read_json(graph / STREET_COVERAGE, 2 * MAX_BOUNDARY)
        if (record["inputs"] != street_receipt(graph)
                or hashlib.sha256(record["boundaries"].encode()).hexdigest() != record["boundaryDigest"]
                or file_digest(graph / "valhalla_tiles.tar") != record["artifactDigest"]
                or boot != street_identity(graph)):
            return
        return boot, {
            "artifactDigest": record["artifactDigest"],
            "boundaryDigest": record["boundaryDigest"],
            "generation": str(uuid.uuid4()),
        }
    except (OSError, KeyError, ValueError, TypeError, AttributeError):
        return None


def street_inputs(graph):
    # The host publishes immutable hardlinks by replacement. The image's
    # file_hashes.txt hashes their names, which survive regional updates.
    files = {}
    for path in sorted(graph.glob("*.pbf")):
        entry = path.lstat()
        if not stat.S_ISREG(entry.st_mode) or not entry.st_size:
            raise ValueError("Invalid Valhalla street input")
        files[path.name] = [entry.st_ino, entry.st_size, entry.st_mtime_ns]
    return files


STREET_ATTEMPT = ".openmapx-pbf-attempt.json"
STREET_FILE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*\.pbf")


def activation_preview(graph, env, revision, expires, *, source=None):
    if (env.get("use_tiles_ignore_pbf", "False").lower() != "false"
            or env.get("serve_tiles", "True").lower() != "true"):
        raise ValueError("Managed street builds are disabled")
    source = source or graph
    inputs = street_inputs(source)
    if not 0 < len(inputs) <= 256 or not all(STREET_FILE.fullmatch(name) for name in inputs):
        raise ValueError("Missing or invalid street inputs")
    previous = optional_json(graph / STREET_ATTEMPT) or {}
    options = {name: env.get(name) for name in (*IMAGE_SETTINGS, "use_default_speeds_config")}
    config = read_config(source)
    payload = [revision, expires, inputs, options, config, previous]
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    # Space for staging while retaining the current graph. This is a minimum,
    # not a bound on elevation, tile sizes or the builder's temporary files.
    minimum = 3 * sum(values[1] for values in inputs.values()) + 64 * 1024**2
    return {
        "approval": f"{expires}.{digest}", "files": sorted(inputs),
        "previous": previous.get("phase", "none"), "startedAt": previous.get("startedAt"),
        "minimum": minimum,
        "available": shutil.disk_usage(graph).free,
    }


def remaining(deadline):
    seconds = deadline / 1000 - time.time()
    if seconds <= 0:
        raise TimeoutError("Expired graph activation")
    return seconds


def build_staged_graph(stage, env, deadline):
    # Use the pinned image's build settings and auxiliary downloads only here.
    # Its outer entrypoint chmods *every* file, including the PBF hardlinks.
    # Call the configuration and archive steps directly instead.
    config = stage / "valhalla.json"
    builder = dict(env, path_extension=stage.name, force_rebuild="True",
                   serve_tiles="False", build_transit="False", tile_urls="",
                   server_threads=server_threads(), tileset_name="", traffic_name="")
    for name in ("build_elevation", "build_time_zones", "build_admins"):
        builder[name] = str(builder.get(name, "False").lower() == "true")
    subprocess.run(["/valhalla/scripts/configure_valhalla.sh"], cwd=stage, env=builder,
                   check=True, timeout=remaining(deadline))
    subprocess.run(["valhalla_build_extract", "-c", str(config), "-O"], cwd=stage,
                   check=True, timeout=remaining(deadline))
    child = subprocess.Popen(service_command(stage, env), start_new_session=True)
    try:
        until = time.monotonic() + min(60, remaining(deadline))
        while not backend_serving(("127.0.0.1", 8004)):
            if child.poll() is not None or time.monotonic() >= until:
                raise RuntimeError("Graph validation failed")
            time.sleep(0.25)
    finally:
        stop_group(child)


def read_config(graph):
    try:
        return read_json(graph / "valhalla.json")
    except ValueError:
        # The write of it was cut short: the complete copy is beside it.
        if not (graph / PENDING_CONFIG).exists():
            raise
        return read_json(graph / PENDING_CONFIG)


def write_config(graph, config):
    # In place, because the container mounts this one file. The complete copy
    # beside it lets the next start repeat a write that was cut short.
    atomic_json(graph / PENDING_CONFIG, config)
    with (graph / "valhalla.json").open("w") as output:
        json.dump(config, output)
        output.flush()
        os.fsync(output.fileno())
    (graph / PENDING_CONFIG).unlink()


def complete_config(graph):
    # Render replaces this file when the release's or the operator's version of
    # it changes. Both hold only what differs from the engine's defaults, which
    # the image fills in while it builds a graph and a restart must fill in here.
    config = read_config(graph)
    if (graph / PENDING_CONFIG).exists():
        write_config(graph, config)
    if "tile_extract" in config.get("mjolnir", {}):
        return
    config = json.loads(subprocess.run(
        ["valhalla_build_config", "--merge-config", str(graph / "valhalla.json")],
        stdout=subprocess.PIPE, check=True, timeout=60).stdout)
    # The paths configure_valhalla.sh sets in the image.
    config["mjolnir"].update(
        tile_dir=str(graph / "valhalla_tiles"), tile_extract=str(graph / "valhalla_tiles.tar"),
        traffic_extract=str(graph / "traffic.tar"), admin=str(graph / "admins.sqlite"),
        timezone=str(graph / "timezones.sqlite"), transit_dir=str(graph / "transit_tiles"),
        transit_feeds_dir="/gtfs_feeds")
    config["additional_data"]["elevation"] = str(graph / "elevation_data")
    write_config(graph, config)


def publish_street_graph(graph, stage, attempt, inputs):
    # The image writes absolute stage paths. Only rewrite its owned paths,
    # preserving the operator's other configuration and the bind-mounted inode.
    config = read_json(stage / "valhalla.json")
    for group in ("mjolnir", "additional_data"):
        for key, value in config[group].items():
            if isinstance(value, str) and value.startswith(str(stage) + "/"):
                config[group][key] = str(graph / Path(value).relative_to(stage))
    retain_clean_tiles(stage, graph)
    # No receipt may survive a partial multi-file publication. The old traffic
    # manifest and live extract belong to the old tiles, even if names match.
    atomic_json(graph / STREET_ATTEMPT, dict(attempt, phase="publishing"))
    atomic_json(graph / STREET_RECEIPT, {})
    (graph / STREET_COVERAGE).unlink(missing_ok=True)
    old = stage / "retired"
    old.mkdir()
    for name in (CLEAN_RECEIPT, CLEAN_TILES, GENERATIONS_MANIFEST, UNVERIFIED_GENERATIONS, "traffic-engine.json",
                 "traffic.tar", ".traffic-way-edges.previous", "valhalla_tiles",
                 "valhalla_tiles.tar", "admins.sqlite", "timezones.sqlite",
                 "elevation_data", "default_speeds.json"):
        if (graph / name).exists():
            (graph / name).rename(old / name)
        if (stage / name).exists():
            (stage / name).rename(graph / name)
    write_config(graph, config)
    fsync_directory(graph)
    publish_street_coverage(graph, stage, inputs)
    atomic_json(graph / STREET_RECEIPT, inputs)
    atomic_json(graph / STREET_ATTEMPT, dict(attempt, phase="completed"))


def require_idle_traffic(graph):
    # Only the traffic supervisor may settle, withdraw or expire its requests.
    request = optional_json(graph / ".traffic-request.json")
    result = optional_json(graph / ".traffic-result.json")
    if (graph / MAINTENANCE_FENCE).exists() or (graph / ".traffic-disable.json").exists():
        raise ValueError("Traffic recovery required")
    if request is None or request.get("withdrawn") is True:
        return
    if not isinstance(result, dict) or result.get("operationId") != request["operationId"]:
        raise ValueError("Traffic maintenance pending")


def activate_streets(graph, state, env, revision, approval, deadline):
    expires = int(approval.split(".")[0])
    preview = activation_preview(graph, env, revision, expires)
    if approval != preview["approval"] or preview["available"] < preview["minimum"]:
        raise ValueError("Graph approval changed or insufficient space")
    require_idle_traffic(graph)
    inputs = street_inputs(graph)
    config = read_config(graph)
    with tempfile.TemporaryDirectory(prefix=".openmapx-streets-", dir=graph) as work:
        stage = Path(work)
        for name in inputs:
            os.link(graph / name, stage / name, follow_symlinks=False)
        (stage / "valhalla.json").write_text(json.dumps(config))
        # A stale or replayed confirmation must not authorize even one tool.
        # Compare the pinned names themselves, even if a link changed and
        # changed back between the first observation and os.link().
        current = activation_preview(graph, env, revision, expires, source=stage)
        if (street_inputs(stage) != inputs or street_inputs(graph) != inputs
                or read_config(graph) != config
                or approval != current["approval"] or current["available"] < current["minimum"]):
            raise ValueError("Changed activation inputs")
        remaining(min(expires, deadline))
        attempt = {"phase": "building", "revision": revision, "approval": approval,
                   "startedAt": int(time.time() * 1000)}
        atomic_json(graph / STREET_ATTEMPT, attempt)
        try:
            atomic_json(stage / STREET_RECEIPT, inputs)
            build_staged_graph(stage, env, deadline)
            with writer_lock(state / "live-state.json"):
                remaining(deadline)
                require_idle_traffic(graph)
                if (street_inputs(stage) != inputs or street_inputs(graph) != inputs
                        or read_config(graph) != config):
                    raise ValueError("Changed graph before publication")
                publish_street_graph(graph, stage, attempt, inputs)
        except Exception:
            if optional_json(graph / STREET_ATTEMPT) == attempt:
                atomic_json(graph / STREET_ATTEMPT, dict(attempt, phase="failed"))
            raise


def server_threads():
    return str(len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count() or 1)


def street_receipt(graph):
    built = optional_json(graph / STREET_RECEIPT)
    if built is None:
        return None
    if not (isinstance(built, dict) and 0 < len(built) <= 256 and all(
        STREET_FILE.fullmatch(name)
        and isinstance(identity, list) and len(identity) == 3
        and all(type(value) is int and value > 0 for value in identity)
        for name, identity in built.items()
    )):
        raise ValueError("Invalid graph receipt")
    return built


def check_tile_archive(archive):
    # The pinned extractor stores <offset, tile, length> rows in index.bin.
    # Check the extent of the final member without scanning a planet archive.
    with archive.open("rb") as source:
        header = source.read(512)
        size = os.fstat(source.fileno()).st_size
        if len(header) != 512 or not header.startswith(b"index.bin\0"):
            raise RuntimeError("Missing tile index")
        length = int(header[124:136].rstrip(b"\0 ") or b"0", 8)
        if length <= 0 or length % 16 or 512 + length > size:
            raise RuntimeError("Invalid tile index")
        source.seek(512 + length - 16)
        offset, _, count = struct.unpack("<QII", source.read(16))
        if not count or offset < 512 + length or offset + count > size:
            raise RuntimeError("Incomplete tile archive")


def service_command(graph, env):
    # configure_valhalla.sh decides to build missing supporting files BEFORE
    # looking at use_tiles_ignore_pbf. Never enter that script on a restart.
    managed = env.get("use_tiles_ignore_pbf", "False").lower() != "true"
    tiles = graph / "valhalla_tiles"
    archive = graph / "valhalla_tiles.tar"
    if (env.get("serve_tiles", "True").lower() != "true"
            or (not street_receipt(graph) and managed)
            or not archive.is_file() or archive.is_symlink() or not archive.stat().st_size
            or (managed and (tiles.is_symlink() or not any(tiles.rglob("*.gph"))))):
        raise RuntimeError("No complete graph to serve")
    if managed:
        check_tile_archive(archive)
    config = graph / "valhalla.json"
    settings = read_json(config).get("mjolnir", {})
    if (settings.get("tile_extract") != str(archive)
            or settings.get("traffic_extract") != str(graph / "traffic.tar")
            or settings.get("tile_dir") != str(tiles)):
        raise RuntimeError("Graph configuration does not match the managed paths")
    return ["valhalla_service", str(config), server_threads()]


def street_status(graph):
    if image_environment(os.environ).get("use_tiles_ignore_pbf", "False").lower() == "true":
        return {"state": "unknown", "files": []}
    try:
        built = street_receipt(graph)
        if built:
            return {
                "state": "current" if built == street_inputs(graph) else "changed",
                "files": sorted(built),
            }
    except (OSError, ValueError):
        pass
    return {"state": "unknown", "files": []}


def graph_metadata_snapshot(graph_dir):
    graph_dir = Path(graph_dir)
    maintenance = graph_dir / MAINTENANCE_FENCE
    try:
        maintenance.stat()
        return None
    except FileNotFoundError:
        pass
    except OSError:
        return None
    try:
        generations_path = graph_dir / GENERATIONS_MANIFEST
        engine_path = graph_dir / "traffic-engine.json"
        with generations_path.open("rb") as source:
            generations_raw = source.read(MAX_EVIDENCE_BYTES + 1)
        with engine_path.open("rb") as source:
            engine_raw = source.read(MAX_EVIDENCE_BYTES + 1)
        if (
            len(generations_raw) > MAX_EVIDENCE_BYTES
            or len(engine_raw) > MAX_EVIDENCE_BYTES
        ):
            return None
        generations = json.loads(generations_raw)
        engine = json.loads(engine_raw)
        if not isinstance(engine, dict):
            return None
        generation = valid_generations(generations)
        if (
            generation is None
            or engine.get("schemaVersion") != 1
            or not valid_uuid(engine.get("bootId"))
        ):
            return None
        try:
            maintenance.stat()
            return None
        except FileNotFoundError:
            pass
        except OSError:
            return None
        return {
            "generation": generation,
            "engineBootId": engine["bootId"],
            "generationsDigest": hashlib.sha256(generations_raw).hexdigest(),
            "engineDigest": hashlib.sha256(engine_raw).hexdigest(),
        }
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return None


def valid_generations(generations):
    """The graph generation a coherent maintenance manifest names, else None."""
    if not isinstance(generations, dict):
        return None
    generation = generations.get("graphGeneration")
    completed_at = generations.get("completedAt")
    if (
        generations.get("schemaVersion") != 1
        or not isinstance(generation, str)
        or SHA256_PATTERN.fullmatch(generation) is None
        or generations.get("extractGeneration") != generation
        or generations.get("waysToEdgesGeneration") != generation
        or not isinstance(completed_at, str)
        or not completed_at.endswith(("Z", "z"))
        or datetime.datetime.fromisoformat(completed_at[:-1] + "+00:00").tzinfo
        is None
    ):
        return None
    return generation


def tile_generation(tile_dir, *, published_as=None):
    """The graph generation the maintenance authority computes, recomputed here.

    That authority runs ``find <tile_dir> -type f ! -name way_edges.txt -print0
    | sort -z | xargs -0 sha256sum | sha256sum``: one ``sha256sum`` line per
    regular file, in byte order of its path, hashed again. Use the final
    graph path to compare staged and retained copies before publication. A path ``sha256sum``
    would escape, or an empty directory, has no comparable generation.
    """
    root = os.fspath(tile_dir)
    paths = []
    for directory, children, files in os.walk(root):
        if published_as and any(os.path.islink(os.path.join(directory, name)) for name in children + files):
            raise ValueError("Unexpected link in clean tiles")
        for name in files:
            path = os.path.join(directory, name)
            if name != "way_edges.txt" and stat.S_ISREG(os.lstat(path).st_mode):
                paths.append(os.fsencode(path))
    if not paths:
        raise ValueError("No graph tiles to hash")
    listing = hashlib.sha256()
    for path in sorted(paths):
        if any(character in path for character in (b"\\", b"\n", b"\r")):
            raise ValueError("Tile path cannot be compared")
        digest = hashlib.sha256()
        with open(path, "rb") as tile:
            while block := tile.read(1024 * 1024):
                digest.update(block)
        if published_as:
            path = os.path.join(os.fsencode(published_as), os.path.relpath(path, os.fsencode(root)))
        listing.update(digest.hexdigest().encode() + b"  " + path + b"\n")
    return listing.hexdigest()


def set_aside_generations(graph_dir):
    """Withdraws the graph manifest before an uncoordinated engine start.

    A new boot cannot assume that the old tiles are unchanged. Wait until
    ``reattest_generations`` has hashed what the engine serves. Returns whether a manifest awaits that check, including one an
    interrupted earlier start left behind.
    """
    graph_dir = Path(graph_dir)
    manifest = graph_dir / GENERATIONS_MANIFEST
    unverified = graph_dir / UNVERIFIED_GENERATIONS
    if manifest.exists():
        os.replace(manifest, unverified)
        fsync_directory(graph_dir)
    return unverified.exists()


def reattest_generations(graph_dir, serving, alive, poll_seconds=2):
    """Restores the withdrawn manifest once the started engine serves its tiles.

    If the tiles still hash to the withdrawn generation, the graph, extract and
    way map it names are the ones being served and the manifest is restored;
    otherwise it is dropped, and the data-manager's extract guard rebuilds and
    attests them through coordinated maintenance.
    """
    graph_dir = Path(graph_dir)
    unverified = graph_dir / UNVERIFIED_GENERATIONS
    while not serving():
        if not alive():
            return "stopped"
        time.sleep(poll_seconds)
    try:
        expected = valid_generations(read_json(unverified))
        if expected is None:
            outcome = "invalid"
        elif tile_generation(graph_dir / "valhalla_tiles") != expected:
            outcome = "changed"
        else:
            outcome = "restored"
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        outcome = "unverifiable"
    if not alive() or (graph_dir / MAINTENANCE_FENCE).exists():
        # Maintenance stops the engine before replacing the graph and writes
        # its own manifest; the next start settles the withdrawn one.
        return "stopped"
    if outcome == "restored" and not (graph_dir / GENERATIONS_MANIFEST).exists():
        os.replace(unverified, graph_dir / GENERATIONS_MANIFEST)
    else:
        unverified.unlink(missing_ok=True)
        if outcome == "restored":
            outcome = "superseded"
    fsync_directory(graph_dir)
    return outcome


def backend_serving(address):
    try:
        connection = http.client.HTTPConnection(*address, timeout=2)
        try:
            connection.request("GET", "/status")
            return connection.getresponse().status == 200
        finally:
            connection.close()
    except (OSError, http.client.HTTPException):
        return False


def valid_uuid(value):
    if not isinstance(value, str):
        return False
    try:
        return str(uuid.UUID(value)) == value.lower()
    except (ValueError, AttributeError):
        return False


def iso_timestamp(milliseconds):
    return (
        datetime.datetime.fromtimestamp(milliseconds / 1000, datetime.timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def proof_journal(path, now_ms):
    try:
        value = journal_header(path)
        if not isinstance(value, dict):
            return None
        deadline = value.get("validUntil")
        if (
            value.get("schemaVersion") != 1
            or value.get("phase") != "committed"
            or value.get("uncertain") is not False
            or not valid_uuid(value.get("writeId"))
            or not valid_uuid(value.get("engineBootId"))
            or not isinstance(value.get("routingGraphGeneration"), str)
            or SHA256_PATTERN.fullmatch(value["routingGraphGeneration"]) is None
            or not isinstance(deadline, (int, float))
            or isinstance(deadline, bool)
            or not now_ms < deadline <= now_ms + MAX_LEASE_MS
        ):
            return None
        return value
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return None


def eligible_request(path, body):
    parsed = urlsplit(path)
    if (
        not path.startswith("/")
        or path.startswith("//")
        or parsed.scheme
        or parsed.netloc
        or parsed.path not in PROVABLE_PATHS
    ):
        return body, None
    endpoint = parsed.path[1:]
    try:
        request = json.loads(body)
    except (UnicodeDecodeError, json.JSONDecodeError):
        return body, None
    if not isinstance(request, dict):
        return body, None
    request_id = request.pop("openmapx_request_id", None)
    forwarded = json.dumps(request, separators=(",", ":")).encode()
    costing = request.get("costing")
    date_time = request.get("date_time")
    costing_options = request.get("costing_options")
    options = (
        costing_options.get(costing)
        if isinstance(costing_options, dict) and isinstance(costing, str)
        else None
    )
    speed_types = options.get("speed_types") if isinstance(options, dict) else None
    if (
        not valid_uuid(request_id)
        or costing not in ("auto", "motorcycle")
        or not isinstance(date_time, dict)
        or date_time.get("type") != 0
        or isinstance(date_time.get("type"), bool)
        or not isinstance(speed_types, list)
        or "current" not in speed_types
        or options.get("ignore_closures") is True
    ):
        return forwarded, None
    return forwarded, {
        "requestId": request_id,
        "endpoint": endpoint,
        "costing": costing,
    }


def trace_avoids_partial_edges(value, partial_ids):
    """A blended current_flow alone cannot certify complete route coverage."""
    if partial_ids is None:
        return False
    if not partial_ids:
        return True
    edges = value.get("edges")
    return isinstance(edges, list) and bool(edges) and all(
        isinstance(edge, dict)
        and type(edge.get("id")) is int
        and 0 <= edge["id"] < 1 << 46
        and edge["id"] not in partial_ids
        for edge in edges
    )


def sanitized_response(body, proof=None, streets=None, partial_ids=()):
    try:
        value = json.loads(body)
    except (UnicodeDecodeError, json.JSONDecodeError):
        return body
    if not isinstance(value, dict):
        return body
    value.pop("openmapx_traffic_proof", None)
    if streets is not None:
        value["openmapx_osm"] = streets
    if proof is not None and (
        proof["endpoint"] != "trace_attributes" or trace_avoids_partial_edges(value, partial_ids)
    ):
        value["openmapx_traffic_proof"] = proof
    return json.dumps(value, separators=(",", ":")).encode()


def proof_for_request(
    eligibility, before, after, graph_before, graph_after, child_alive, now_ms
):
    if (
        eligibility is None
        or before is None
        or after is None
        or graph_before is None
        or graph_after is None
        or graph_before != graph_after
        or not child_alive()
    ):
        return None
    identity = ("writeId", "routingGraphGeneration", "engineBootId")
    if any(before.get(key) != after.get(key) for key in identity):
        return None
    if graph_after["engineBootId"] != after["engineBootId"]:
        return None
    deadline = min(before["validUntil"], after["validUntil"])
    if not now_ms < deadline <= now_ms + MAX_LEASE_MS:
        return None
    # The engine serves a write until its lease ends; one route answer claims
    # at most two minutes of it.
    deadline = min(deadline, now_ms + MAX_PROOF_MS)
    return {
        "schemaVersion": 1,
        "requestId": eligibility["requestId"],
        "writeId": after["writeId"],
        "graphGeneration": after["routingGraphGeneration"],
        "engineBootId": after["engineBootId"],
        "validUntil": iso_timestamp(deadline),
        "evaluatedAt": iso_timestamp(now_ms),
        "endpoint": eligibility["endpoint"],
        "costing": eligibility["costing"],
    }


class ProofProxyHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        self.forward()

    def do_POST(self):
        self.forward()

    def send_json_error(self, status, code):
        body = json.dumps({"error": code}, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.send_header("connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def forward(self):
        self._forward_bounded()

    def _forward_bounded(self):
        parsed = urlsplit(self.path)
        if (
            not self.path.startswith("/")
            or parsed.scheme
            or parsed.netloc
            or self.headers.get("transfer-encoding")
        ):
            self.send_json_error(400, "invalid_proxy_request")
            return
        content_lengths = self.headers.get_all("content-length", [])
        if len(content_lengths) > 1:
            self.send_json_error(400, "invalid_content_length")
            return
        raw_length = content_lengths[0] if content_lengths else None
        try:
            length = int(raw_length or "0")
        except ValueError:
            self.send_json_error(400, "invalid_content_length")
            return
        if length < 0:
            self.send_json_error(400, "invalid_content_length")
            return
        if length > MAX_REQUEST_BYTES:
            self.send_json_error(413, "routing_request_too_large")
            return
        try:
            body = self.rfile.read(length)
        except socket.timeout:
            self.send_json_error(408, "routing_client_timeout")
            return
        if len(body) != length:
            self.send_json_error(400, "truncated_proxy_request")
            return
        forwarded_body, eligibility = (
            eligible_request(self.path, body)
            if self.command == "POST"
            else (body, None)
        )
        if eligibility:
            graph_before = graph_metadata_snapshot(self.server.graph_dir)
            before = proof_journal(self.server.journal_path, int(time.time() * 1000))
        else:
            graph_before = None
            before = None
        request_connection_headers = {
            token.strip().lower()
            for value in self.headers.get_all("connection", [])
            for token in value.split(",")
            if token.strip()
        }
        request_headers = {
            key: value
            for key, value in self.headers.items()
            if key.lower()
            not in HOP_BY_HOP_HEADERS
            | request_connection_headers
            | {"host", "content-length", "accept-encoding"}
        }
        request_headers["accept-encoding"] = "identity"
        request_headers["content-length"] = str(len(forwarded_body))
        connection = http.client.HTTPConnection(
            *self.server.backend_address, timeout=self.server.backend_timeout
        )
        try:
            connection.request(
                self.command, self.path, body=forwarded_body, headers=request_headers
            )
            response = connection.getresponse()
            response_body = response.read(MAX_RESPONSE_BYTES + 1)
            if len(response_body) > MAX_RESPONSE_BYTES:
                self.send_json_error(502, "routing_backend_response_too_large")
                return
            if response.getheader("content-encoding") not in (None, "identity"):
                self.send_json_error(502, "routing_backend_encoding_unsupported")
                return
            now_ms = int(time.time() * 1000)
            if eligibility:
                after = proof_journal(self.server.journal_path, now_ms)
                graph_after = graph_metadata_snapshot(self.server.graph_dir)
            else:
                after = None
                graph_after = None
            proof = None
            if 200 <= response.status < 300:
                proof = proof_for_request(
                    eligibility,
                    before,
                    after,
                    graph_before,
                    graph_after,
                    self.server.child_alive,
                    now_ms,
                )
            streets = None
            if response.status == 200 and urlsplit(self.path).path == "/status":
                streets = street_status(self.server.graph_dir)
                loaded = self.server.street_proof
                if (loaded and streets["state"] != "unknown" and self.server.child_alive()
                        and not (self.server.graph_dir / MAINTENANCE_FENCE).exists()
                        and loaded[0] == street_identity(self.server.graph_dir)):
                    streets["coverage"] = loaded[1]
            response_body = sanitized_response(
                response_body, proof, streets, after.get("partialEdgeIds", ()) if after else ()
            )
            self.send_response(response.status, response.reason)
            response_connection_headers = {
                token.strip().lower()
                for value in response.getheaders()
                if value[0].lower() == "connection"
                for token in value[1].split(",")
                if token.strip()
            }
            for key, value in response.getheaders():
                excluded_response_headers = (
                    HOP_BY_HOP_HEADERS
                    | response_connection_headers
                    | {"content-length", "content-encoding"}
                )
                if key.lower() not in excluded_response_headers:
                    self.send_header(key, value)
            self.send_header("content-length", str(len(response_body)))
            self.end_headers()
            self.wfile.write(response_body)
        except socket.timeout:
            self.send_json_error(504, "routing_backend_timeout")
        except (OSError, http.client.HTTPException):
            self.send_json_error(502, "routing_backend_unavailable")
        finally:
            connection.close()

    def log_message(self, _format, *_args):
        pass


class ProofProxyServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def process_request(self, request, client_address):
        if not self.concurrency.acquire(blocking=False):
            body = b'{"error":"routing_proxy_busy"}'
            response = (
                b"HTTP/1.1 503 Service Unavailable\r\n"
                b"content-type: application/json\r\n"
                + f"content-length: {len(body)}\r\n".encode()
                + b"connection: close\r\n\r\n"
                + body
            )
            try:
                request.sendall(response)
            except OSError:
                pass
            self.shutdown_request(request)
            return
        try:
            request.settimeout(self.client_timeout)
            super().process_request(request, client_address)
        except Exception:
            self.concurrency.release()
            self.shutdown_request(request)
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.concurrency.release()


def create_proxy_server(
    address,
    backend_address,
    journal_path,
    engine_path,
    child_alive,
    *,
    backend_timeout=DEFAULT_BACKEND_TIMEOUT,
    client_timeout=DEFAULT_CLIENT_TIMEOUT,
    max_concurrency=DEFAULT_MAX_CONCURRENCY,
):
    server = ProofProxyServer(address, ProofProxyHandler)
    server.backend_address = backend_address
    server.journal_path = Path(journal_path)
    server.engine_path = Path(engine_path)
    server.graph_dir = server.engine_path.parent
    server.child_alive = child_alive
    server.street_proof = None
    server.backend_timeout = backend_timeout
    server.client_timeout = client_timeout
    server.concurrency = threading.BoundedSemaphore(max_concurrency)
    return server


@contextlib.contextmanager
def writer_lock(state_path):
    lock = Path(str(state_path) + ".lock")
    lock.parent.mkdir(parents=True, exist_ok=True)
    until = time.monotonic() + 25
    while True:
        try:
            lock.mkdir(mode=0o700)
            if os.geteuid() == 0:
                # The data-manager runs as the shared directory's owner. It has
                # to read and clear a lock this root process leaves behind when
                # its container is killed; atomic_json below follows suit.
                owner = lock.parent.stat()
                os.chown(lock, owner.st_uid, owner.st_gid)
            break
        except FileExistsError:
            if time.monotonic() >= until:
                raise TimeoutError("Writer lock did not clear; serving remains stopped")
            time.sleep(0.2)
    try:
        atomic_json(
            lock / "owner.json",
            {
                "pid": os.getpid(),
                "acquiredAt": int(time.time() * 1000),
                "owner": "valhalla-watchdog",
            },
        )
        yield
    finally:
        shutil.rmtree(lock)


def stop_group(child):
    if child.poll() is not None:
        return
    os.killpg(child.pid, signal.SIGTERM)
    try:
        child.wait(timeout=3)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait(timeout=3)


def optional_json(path):
    try:
        return read_json(path)
    except FileNotFoundError:
        return None


def discard_prepared_csv(graph, request):
    prepared = request.get("preparedGeneration")
    csv_root = graph / "predicted-csv"
    if valid_uuid(prepared) and not csv_root.is_symlink():
        shutil.rmtree(csv_root / prepared, ignore_errors=True)


def pending_request(graph):
    try:
        request = optional_json(graph / ".traffic-request.json")
        fence = optional_json(graph / MAINTENANCE_FENCE)
        if request is None or (isinstance(request, dict) and request.get("withdrawn") is True):
            # A confirmed fence holds the full request, even if Data Manager
            # withdrew its offer concurrently with admission.
            request = fence
    except ValueError:
        return None
    if not isinstance(request, dict):
        return None
    operation = request.get("operationId")
    if not isinstance(operation, str) or not SHA256_PATTERN.fullmatch(operation):
        return None
    try:
        result = optional_json(graph / ".traffic-result.json")
    except (ValueError, OSError):
        result = None
    if isinstance(result, dict) and result.get("operationId") == operation:
        # A failed fenced run needs operator repair. A success with its fence
        # still present was interrupted before the final unlink.
        if result.get("ok") is False or (result.get("ok") is True and fence is None):
            return None
    plan = request.get("plan")
    expected = request.get("expectedGeneration")
    deadline = request.get("deadlineAt")
    predicted = plan == "apply-predicted-and-rebuild"
    if (plan not in ("refreshWaysToEdges", "rebuild-extract", "apply-predicted-and-rebuild")
            or "expectedGeneration" not in request
            or (expected is not None and
                (not isinstance(expected, str) or not SHA256_PATTERN.fullmatch(expected)))
            or (predicted and (not expected or not valid_uuid(request.get("preparedGeneration"))))
            or (not predicted and "preparedGeneration" in request)
            or type(deadline) is not int or not 0 < deadline <= 2**53 - 1):
        finish_request(graph, request, False)
        return None
    if time.time() * 1000 >= deadline and fence is None:
        finish_request(graph, request, False)
        return None
    # Reject unusable inputs while still serving. A confirmed fence must
    # instead follow the recovery path, even after a partial publication.
    if predicted and fence is None:
        if (graph / UNVERIFIED_GENERATIONS).exists():
            return None
        try:
            prediction_inputs(graph, request, optional_json(graph / GENERATIONS_MANIFEST))
        except (ValueError, OSError) as error:
            print(f"Rejected predicted traffic request: {error}", file=sys.stderr, flush=True)
            finish_request(graph, request, False)
            discard_prepared_csv(graph, request)
            return None
    return request


def finish_request(graph, request, ok, generation=None):
    atomic_json(graph / ".traffic-result.json", {
        "operationId": request["operationId"], "ok": ok, "graphGeneration": generation,
    })


def current_generation(graph):
    try:
        return valid_generations(optional_json(graph / GENERATIONS_MANIFEST))
    except (ValueError, TypeError):
        return None


def hand_back(graph, path):
    if not stat.S_ISREG(path.lstat().st_mode) or not path.stat().st_size:
        raise ValueError("Missing or empty traffic output")
    if os.geteuid() == 0:
        owner = graph.stat()
        os.chown(path, owner.st_uid, owner.st_gid, follow_symlinks=False)


def retain_clean_tiles(stage, graph):
    # Only the street builder can attest that a graph contains no predictions.
    # Hard links share the initial files until the first bake. The importer
    # always mutates an independent copy, never either of these directories.
    clean = stage / CLEAN_TILES
    shutil.copytree(stage / "valhalla_tiles", clean, copy_function=os.link,
                    ignore=shutil.ignore_patterns("way_edges.txt"), symlinks=True)
    digest = tile_generation(clean, published_as=graph / "valhalla_tiles")
    atomic_json(stage / CLEAN_RECEIPT, {"digest": digest})


def prepare_prediction(graph, stage, csv, empty):
    clean, tiles = graph / CLEAN_TILES, stage / "valhalla_tiles"
    if (shutil.which("cp") and
            b"--reflink" in subprocess.run(["cp", "--help"], capture_output=True).stdout):
        subprocess.run(["cp", "-a", "--reflink=auto", str(clean), str(tiles)], check=True)
    else:
        shutil.copytree(clean, tiles, symlinks=True)
    if tile_generation(tiles, published_as=graph / "valhalla_tiles") != read_json(graph / CLEAN_RECEIPT)["digest"]:
        raise ValueError("The clean traffic tiles changed")
    config = read_config(graph)
    config["mjolnir"].update(tile_dir=str(tiles), tile_extract=str(stage / "valhalla_tiles.tar"),
                             traffic_extract=str(stage / "traffic.tar"))
    atomic_json(stage / "valhalla.json", config)
    args = ["-c", str(stage / "valhalla.json")]
    if not empty:
        subprocess.run(["valhalla_add_predicted_traffic", *args, str(csv)], check=True, timeout=1800)
    build_traffic_outputs(graph, stage, args)
    hand_back(graph, stage / "valhalla_tiles.tar")
    check_tile_archive(stage / "valhalla_tiles.tar")
    if confirm_street_archive(graph, street_identity(graph)):
        record = read_json(graph / STREET_COVERAGE, 2 * MAX_BOUNDARY)
        record["artifactDigest"] = file_digest(stage / "valhalla_tiles.tar")
        atomic_json(stage / STREET_COVERAGE, record)
        hand_back(graph, stage / STREET_COVERAGE)


def build_traffic_outputs(graph, work, config):
    tar = work / "traffic.tar"
    subprocess.run(["valhalla_build_extract", *config, "-t", "-O"], check=True, timeout=1800)
    hand_back(graph, tar)
    clear_offline(tar)
    subprocess.run(["valhalla_ways_to_edges", *config], check=True, timeout=1800)
    hand_back(graph, work / "valhalla_tiles" / "way_edges.txt")
    # Creating way_edges.txt advances the directory mtime.
    os.utime(tar)


def replace_predictions(graph, previous, csv, empty, request):
    stage = graph / ".traffic-staged"
    # A crash during publication can leave any prefix of this set replaced.
    # Restore it under the fence before retrying against the same street graph.
    names = ("valhalla_tiles", "valhalla_tiles.tar", "traffic.tar", STREET_COVERAGE)
    for name in names:
        if (previous / name).exists():
            if name == "valhalla_tiles" and (graph / name).exists():
                shutil.rmtree(graph / name)
            os.replace(previous / name, graph / name)
    try:
        if stage.exists():
            shutil.rmtree(stage)
        stage.mkdir()
        prepare_prediction(graph, stage, csv, empty)
    except Exception:
        # No serving file has changed. Settle the failed request before
        # releasing the fence so a restart can serve the last good graph.
        shutil.rmtree(stage, ignore_errors=True)
        finish_request(graph, request, False)
        (graph / MAINTENANCE_FENCE).unlink()
        fsync_directory(graph)
        raise
    for name in names:
        if (graph / name).exists():
            (graph / name).rename(previous / name)
        if (stage / name).exists():
            (stage / name).rename(graph / name)
    shutil.rmtree(stage)
    fsync_directory(graph)


def prediction_inputs(graph, request, prior, *, recovering=False):
    csv = graph / "predicted-csv" / request["preparedGeneration"]
    if not csv.is_dir() or csv.is_symlink() or csv.parent.is_symlink():
        raise ValueError("Missing prepared traffic")
    marker = csv / ".empty"
    empty = marker.is_file() and not marker.is_symlink()
    if (empty and list(csv.iterdir()) != [marker]) or (not empty and not any(csv.rglob("*.csv"))):
        raise ValueError("Invalid prepared traffic snapshot")
    tiles, receipt = graph / CLEAN_TILES, graph / CLEAN_RECEIPT
    if tiles.is_symlink() or not tiles.is_dir() or receipt.is_symlink() or not receipt.is_file():
        raise ValueError("No verified clean tiles. Activate the street graph before baking.")
    record = read_json(receipt)
    clean = record.get("digest") if isinstance(record, dict) else None
    if not isinstance(clean, str) or not SHA256_PATTERN.fullmatch(clean):
        raise ValueError("Invalid clean tile receipt")
    if not isinstance(prior, dict) or clean not in (request["expectedGeneration"], prior.get("baseGraphGeneration")):
        raise ValueError("The clean tiles belong to a different street graph")
    # Older workers can still offer prepared profiles. Only an explicit
    # withdrawal may start a new operation. A confirmed, interrupted swap
    # must recover under its original fence before routing can resume.
    if not empty and not recovering:
        raise ValueError("Cannot verify current permissions for predicted traffic")
    return csv, empty, clean


def rebuild(graph, request, state_path):
    """Run offline. A retry of a partial bake always starts with the original tiles."""
    predicted = request["plan"] == "apply-predicted-and-rebuild"
    generation = request["expectedGeneration"]
    prior = optional_json(graph / GENERATIONS_MANIFEST) or {}
    fence = graph / MAINTENANCE_FENCE
    retry = fence.exists()
    if predicted:
        csv, empty, base = prediction_inputs(graph, request, prior, recovering=retry)
    else:
        base = prior.get("baseGraphGeneration")

    tiles, tar = graph / "valhalla_tiles", graph / "traffic.tar"
    previous = graph / ".traffic-previous"
    if retry:
        if read_json(fence) != request:
            raise ValueError("Foreign traffic maintenance fence")
    else:
        if generation != current_generation(graph) or (graph / UNVERIFIED_GENERATIONS).exists():
            raise ValueError("Traffic graph changed")
        if predicted and tile_generation(tiles) != generation:
            raise ValueError("Prepared rows belong to different tiles")
        # Hashing the tiles can outlast the remaining admission window.
        if time.time() * 1000 >= request["deadlineAt"]:
            raise ValueError("Expired traffic request")
        # Publish before checking for withdrawal. A crash before confirmation
        # must never turn a late fence into permission to mutate on restart.
        atomic_json(fence, dict(request, admitting=True))
        if optional_json(graph / ".traffic-request.json") != request:
            fence.unlink()
            fsync_directory(graph)
            return False
        if previous.exists():
            shutil.rmtree(previous)
        atomic_json(fence, request)
    # A writer already past its fence check can still hold the old tar.
    # Drain that writer. Later writers recheck the fence under the same lock.
    with writer_lock(state_path):
        pass
    previous.mkdir(exist_ok=True)
    if previous.is_symlink() or tiles.is_symlink() or tar.is_symlink():
        raise ValueError("Unexpected maintenance link")
    if predicted:
        replace_predictions(graph, previous, csv, empty, request)
        has_predictions = not empty
    else:
        has_predictions = prior.get("predicted") is True
        if tar.exists() and not (previous / tar.name).exists():
            tar.rename(previous / tar.name)
        ways = tiles / "way_edges.txt"
        if ways.exists() and not (previous / ways.name).exists():
            ways.rename(previous / ways.name)
        build_traffic_outputs(graph, graph, ["-c", str(graph / "valhalla.json")])
    generation = tile_generation(tiles)
    if not predicted and generation != valid_generations(prior):
        # Rebuilding an extract cannot establish the provenance of changed tiles.
        base = None
        has_predictions = False
    atomic_json(graph / GENERATIONS_MANIFEST, {
        "schemaVersion": 1,
        "graphGeneration": generation,
        "predicted": has_predictions,
        "baseGraphGeneration": base,
        "extractGeneration": generation,
        "waysToEdgesGeneration": generation,
        "completedAt": iso_timestamp(int(time.time() * 1000)),
        "operationId": request["operationId"],
    })
    return True


def restore_way_map(graph):
    previous = graph / ".traffic-way-edges.previous"
    if previous.exists():
        ways = graph / "valhalla_tiles/way_edges.txt"
        if previous.stat().st_size:
            hand_back(graph, previous)
            previous.replace(ways)
        else:  # no map existed before the refresh
            ways.unlink(missing_ok=True)
            previous.unlink()


def supervise(command, graph_dir=Path("/custom_files"), state_dir=Path("/traffic-state"),
              proxy_address=None, backend_address=("127.0.0.1", 8004)):
    graph = Path(graph_dir)
    restore_way_map(graph)
    fence = graph / MAINTENANCE_FENCE
    provisional = optional_json(fence)
    if isinstance(provisional, dict) and provisional.get("admitting") is True:
        fence.unlink()
        fsync_directory(graph)
    if command is None:
        complete_config(graph)
    while True:
        if (graph / ".traffic-disable.json").exists():
            raise RuntimeError("Traffic supervisor disabled serving")
        request = pending_request(graph)
        offline = request and request["plan"] != "refreshWaysToEdges"
        if offline:
            try:
                # The manifest is the commit point. A crash before the result
                # only needs a healthy restart if the tools already finished.
                generation = current_generation(graph)
                if fence.exists() and read_json(fence) != request:
                    raise ValueError("Foreign traffic maintenance fence")
                if generation and read_json(graph / GENERATIONS_MANIFEST).get("operationId") == request["operationId"]:
                    if tile_generation(graph / "valhalla_tiles") != generation:
                        raise ValueError("Committed graph changed before restart")
                elif not rebuild(graph, request, Path(state_dir) / "live-state.json"):
                    continue
            except TimeoutError:
                # The Data Manager supervisor reaps abandoned writer locks.
                # A killed watchdog may itself have left one during the drain.
                raise
            except Exception:
                finish_request(graph, request, False)
                raise
        elif fence.exists():
            raise RuntimeError("Unresolved maintenance fence")
        # A fenced predicted-traffic recovery may first have to restore tiles.
        launch = command or service_command(graph, image_environment(os.environ))
        code = serve(launch, graph, state_dir, proxy_address, backend_address,
                     request if offline else None)
        if code is not None:
            return code


def serve(command, graph_dir, state_dir, proxy_address, backend_address, maintenance):
    state_path = Path(state_dir) / "live-state.json"
    journal_path = Path(str(state_path) + ".journal.json")
    coordinated = maintenance is not None
    if coordinated:
        # The authority's fresh manifest supersedes any withdrawn one.
        (Path(graph_dir) / UNVERIFIED_GENERATIONS).unlink(missing_ok=True)
        withdrawn = False
    else:
        # Withdrawn before the new boot is announced, so no writer pairs the
        # old graph proof with an engine that may still rebuild its tiles.
        withdrawn = set_aside_generations(graph_dir)
    # A restart can never serve unverified bytes retained from a prior container.
    with writer_lock(state_path):
        clear_offline(Path(graph_dir) / "traffic.tar")
        atomic_json(state_path, [])
        atomic_json(
            journal_path,
            {
                "schemaVersion": 1,
                "graphGeneration": "engine-start-clear",
                "phase": "committed",
                "validUntil": int(time.time() * 1000) + 120_000,
                "identities": [],
            },
        )
        atomic_json(
            Path(graph_dir) / "traffic-engine.json",
            {
                "schemaVersion": 1,
                "bootId": str(uuid.uuid4()),
                "startedAt": int(time.time() * 1000),
            },
        )
    child_env = image_environment(os.environ)
    child_env.update(use_tiles_ignore_pbf="True", force_rebuild="False")
    boot = street_identity(graph_dir) if command[0] == "valhalla_service" else None
    child = subprocess.Popen(command, start_new_session=True, env=child_env)
    proxy = None
    proxy_thread = None
    stopping = False

    def settle_withdrawn_manifest():
        try:
            outcome = reattest_generations(
                graph_dir,
                lambda: backend_serving(backend_address),
                lambda: child.poll() is None and not stopping,
            )
        except Exception as error:
            outcome = "failed: " + type(error).__name__
        print(
            "Traffic graph manifest after uncoordinated start: " + outcome,
            file=sys.stderr,
            flush=True,
        )

    if withdrawn:
        threading.Thread(
            target=settle_withdrawn_manifest, name="traffic-graph-reattest", daemon=True
        ).start()

    def request_stop(_number, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    refresh = None
    ways = graph_dir / "valhalla_tiles/way_edges.txt"
    previous = graph_dir / ".traffic-way-edges.previous"
    try:
        if maintenance:
            until = time.monotonic() + 60
            while not backend_serving(backend_address):
                if stopping:
                    return 0
                if child.poll() is not None or time.monotonic() >= until:
                    finish_request(graph_dir, maintenance, False)
                    raise RuntimeError("Valhalla did not become healthy")
                time.sleep(0.5)
            if (graph_dir / ".traffic-disable.json").exists():
                return 78
            manifest = read_json(graph_dir / GENERATIONS_MANIFEST)
            generation = valid_generations(manifest)
            fence = graph_dir / MAINTENANCE_FENCE
            if (not generation or manifest.get("operationId") != maintenance["operationId"]
                    or (optional_json(fence) or optional_json(graph_dir / ".traffic-request.json")) != maintenance):
                raise ValueError("Traffic request changed before admission")
            # Leave no interval in which settlement sees neither fence nor result.
            finish_request(graph_dir, maintenance, True, generation)
            fence.unlink(missing_ok=True)
            fsync_directory(graph_dir)
            discard_prepared_csv(graph_dir, maintenance)
            shutil.rmtree(graph_dir / ".traffic-previous", ignore_errors=True)

        if proxy_address is not None:
            proxy = create_proxy_server(
                proxy_address,
                backend_address,
                journal_path,
                Path(graph_dir) / "traffic-engine.json",
                lambda: child.poll() is None,
            )
            proxy_thread = threading.Thread(
                target=proxy.serve_forever, name="traffic-proof-proxy", daemon=True
            )
            proxy_thread.start()
            if boot:
                def attest_streets(server):
                    server.street_proof = confirm_street_archive(graph_dir, boot)
                threading.Thread(target=attest_streets, args=(proxy,),
                                 name="street-archive-reattest", daemon=True).start()
        while child.poll() is None and not stopping:
            if proxy_thread is not None and not proxy_thread.is_alive():
                print(
                    "Traffic proof proxy stopped; stopping engine",
                    file=sys.stderr,
                    flush=True,
                )
                stop_group(child)
                return 78
            if (graph_dir / ".traffic-disable.json").exists():
                return 78
            # Keep checking the journal while the online tool runs.
            if refresh:
                if refresh.poll() is not None or time.monotonic() >= refresh_until:
                    ok = refresh.returncode == 0 and current_generation(graph_dir) == generation
                    stop_group(refresh)
                    if ok:
                        try:
                            hand_back(graph_dir, ways)
                        except (OSError, ValueError):
                            ok = False
                    if ok:
                        previous.unlink()
                    else:
                        restore_way_map(graph_dir)
                    finish_request(graph_dir, request, ok, generation)
                    refresh = None
            elif (request := pending_request(graph_dir)) and backend_serving(backend_address):
                if not (graph_dir / UNVERIFIED_GENERATIONS).exists():
                    generation = current_generation(graph_dir)
                    if generation != request["expectedGeneration"]:
                        finish_request(graph_dir, request, False)
                    elif request["plan"] == "refreshWaysToEdges":
                        # Publish the backup only once complete. Its presence
                        # on boot means a tool may have left partial output.
                        temporary = previous.with_suffix(".tmp")
                        try:
                            if ways.exists():
                                shutil.copy2(ways, temporary)
                            else:
                                temporary.write_bytes(b"")
                            remaining = request["deadlineAt"] / 1000 - time.time()
                            if remaining <= 0:
                                raise TimeoutError("Expired way map refresh")
                            temporary.replace(previous)
                            refresh = subprocess.Popen(
                                ["valhalla_ways_to_edges", "-c", str(graph_dir / "valhalla.json")],
                                start_new_session=True,
                            )
                            refresh_until = time.monotonic() + min(1800, remaining)
                        except OSError:
                            temporary.unlink(missing_ok=True)
                            restore_way_map(graph_dir)
                            finish_request(graph_dir, request, False)
                    else:
                        return None  # finally stops the engine before the offline pass
            if not lease_allows_serving(journal_path):
                try:
                    outcome = clear_expired(graph_dir, state_path, journal_path)
                except Exception as error:
                    print(
                        "Traffic lease clear failed: " + type(error).__name__,
                        file=sys.stderr,
                        flush=True,
                    )
                    outcome = "invalid"
                if outcome == "cleared":
                    print(
                        "Traffic lease expired; cleared its records in place, engine keeps serving",
                        file=sys.stderr,
                        flush=True,
                    )
                elif outcome == "invalid":
                    print(
                        "Traffic journal invalid; stopping engine before restart",
                        file=sys.stderr,
                        flush=True,
                    )
                    stop_group(child)
                    return 78
            time.sleep(2)
        return child.returncode if child.poll() is not None else 0
    finally:
        if refresh is not None:
            stop_group(refresh)
            restore_way_map(graph_dir)
        if proxy is not None:
            proxy.shutdown()
            proxy.server_close()
        if proxy_thread is not None:
            proxy_thread.join(timeout=3)
        stop_group(child)


if __name__ == "__main__":
    try:
        graph = Path("/custom_files")
        env = image_environment(os.environ)
        args = sys.argv[1:]
        if len(args) == 3 and args[0] == "preview-streets":
            print(json.dumps(activation_preview(graph, env, args[1], int(args[2]))))
            sys.exit(0)
        # Exclude an engine even if Docker starts one between host inspection
        # and consumption. No file on disk or traffic request enters this path.
        lock = os.open(graph, os.O_RDONLY)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if len(args) == 4 and args[0] == "activate-streets":
            activate_streets(graph, Path("/traffic-state"), env, args[1], args[2], int(args[3]))
        elif args in (["serve"], ["build_tiles"]):
            sys.exit(supervise(None, proxy_address=("0.0.0.0", 8002)))
        else:
            raise ValueError("Unknown command")
    except Exception as error:
        print(
            "Valhalla could not start. Check traffic recovery and the graph receipt. "
            "For bootstrap or repair run openmapx data activate-valhalla on the host. "
            + type(error).__name__,
            file=sys.stderr,
        )
        sys.exit(78)
