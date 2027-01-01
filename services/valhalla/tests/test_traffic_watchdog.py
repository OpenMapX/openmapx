import importlib.util
import hashlib
import http.client
import http.server
import json
import os
import pathlib
import shutil
import signal
import socket
import struct
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
import uuid

SCRIPT = pathlib.Path(__file__).parents[1] / "scripts" / "traffic-watchdog.py"
spec = importlib.util.spec_from_file_location("watchdog", SCRIPT)
watchdog = importlib.util.module_from_spec(spec)
spec.loader.exec_module(watchdog)


class QuietThreadingHTTPServer(http.server.ThreadingHTTPServer):
    # server_close() then waits for in-flight handlers: one the proxy timed out
    # on may still write evidence into the test's directory as it is removed.
    daemon_threads = False

    def handle_error(self, _request, _client_address):
        pass


class BackendHandler(http.server.BaseHTTPRequestHandler):
    def _reply(self):
        length = int(self.headers.get("content-length", "0"))
        body = self.rfile.read(length)
        self.server.requests.append((self.command, self.path, dict(self.headers), body))
        if self.server.on_request:
            self.server.on_request()
        if self.server.delay:
            time.sleep(self.server.delay)
        payload = self.server.response_body
        self.send_response(self.server.response_status)
        self.send_header("content-type", self.server.response_type)
        self.send_header("x-backend", "yes")
        for key, value in self.server.response_headers:
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(payload)

    do_GET = _reply
    do_POST = _reply

    def log_message(self, _format, *_args):
        pass


class HttpFixture:
    def __init__(self, root, *, max_concurrency=4, timeout=1, client_timeout=None):
        self.root = pathlib.Path(root)
        self.journal = self.root / "live-state.json.journal.json"
        self.engine = self.root / "traffic-engine.json"
        self.generations = self.root / "traffic-generations.json"
        self.maintenance = self.root / ".traffic-maintenance.json"
        self.child_alive = True
        self.backend = QuietThreadingHTTPServer(("127.0.0.1", 0), BackendHandler)
        self.backend.requests = []
        self.backend.response_status = 200
        self.backend.response_type = "application/json"
        self.backend.response_body = json.dumps(
            {"trip": {"status": 0}, "openmapx_traffic_proof": {"forged": True}}
        ).encode()
        self.backend.response_headers = []
        self.backend.on_request = None
        self.backend.delay = 0
        proxy_options = {
            "backend_timeout": timeout,
            "max_concurrency": max_concurrency,
        }
        if client_timeout is not None:
            proxy_options["client_timeout"] = client_timeout
        self.proxy = watchdog.create_proxy_server(
            ("127.0.0.1", 0),
            self.backend.server_address,
            self.journal,
            self.engine,
            lambda: self.child_alive,
            **proxy_options,
        )
        # Poll for fixture shutdown promptly. Both servers still drain their
        # handlers and the real proxy keeps its production request deadlines.
        self.threads = [
            threading.Thread(
                target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
            )
            for server in (self.backend, self.proxy)
        ]
        for thread in self.threads:
            thread.start()

    def close(self):
        self.proxy.shutdown()
        self.backend.shutdown()
        self.proxy.server_close()
        self.backend.server_close()
        for thread in self.threads:
            thread.join(timeout=2)

    def write_evidence(
        self,
        *,
        now=None,
        write_id=None,
        graph=None,
        boot=None,
        base_graph=None,
        **changes,
    ):
        now = int(time.time() * 1000) if now is None else now
        write_id = str(uuid.uuid4()) if write_id is None else write_id
        boot = str(uuid.uuid4()) if boot is None else boot
        graph = "b" * 64 if graph is None else graph
        base_graph = "a" * 64 if base_graph is None else base_graph
        value = {
            "schemaVersion": 1,
            "writeId": write_id,
            "routingGraphGeneration": graph,
            "engineBootId": boot,
            "phase": "committed",
            "uncertain": False,
            "validUntil": now + 60_000,
        }
        value.update(changes)
        self.journal.write_text(json.dumps(value))
        self.engine.write_text(
            json.dumps({"schemaVersion": 1, "bootId": boot, "startedAt": now})
        )
        self.generations.write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "graphGeneration": base_graph,
                    "extractGeneration": base_graph,
                    "waysToEdgesGeneration": base_graph,
                    "completedAt": watchdog.iso_timestamp(now),
                }
            )
        )
        return value

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection(*self.proxy.server_address, timeout=3)
        connection.request(method, path, body=body, headers=headers or {})
        response = connection.getresponse()
        payload = response.read()
        result = (response.status, dict(response.getheaders()), payload)
        connection.close()
        return result


def fixture():
    data = bytearray(3072)
    data[:9] = b"index.bin"
    data[124:136] = b"00000000020\0"
    struct.pack_into("<QII", data, 512, 1536, 10, 40)
    struct.pack_into("<QQIIII", data, 1536, 10, 0, 1, 3, 0, 0)
    struct.pack_into("<Q", data, 1568, (255 << 28) | (255 << 36))
    return data


def graph_tiles(root):
    tiles = pathlib.Path(root) / "valhalla_tiles"
    for name, payload in (
        ("2/000/519/120.gph", b"level two"),
        ("0/003/196.gph", b"level zero"),
        ("1/051/305.gph", b"level one"),
        ("way_edges.txt", b"1,2\n"),
    ):
        (tiles / name).parent.mkdir(parents=True, exist_ok=True)
        (tiles / name).write_bytes(payload)
    return tiles


def manifest(generation):
    return {
        "schemaVersion": 1,
        "graphGeneration": generation,
        "extractGeneration": generation,
        "waysToEdgesGeneration": generation,
        "completedAt": "2026-10-29T13:28:57.011Z",
    }


class TrafficWatchdogTest(unittest.TestCase):
    def test_image_settings_reach_the_entrypoint_in_lower_case(self):
        env = watchdog.image_environment(
            {"SERVE_TILES": "False", "BUILD_ELEVATION": "True", "PATH": "/bin"}
        )
        self.assertEqual(env["serve_tiles"], "False")
        self.assertEqual(env["build_elevation"], "True")
        self.assertEqual(env["SERVE_TILES"], "False")
        self.assertEqual(env["PATH"], "/bin")
        self.assertNotIn("build_admins", env)

    def test_offline_clear_preserves_inode_and_validates_bounds_first(self):
        with tempfile.TemporaryDirectory() as root:
            path = pathlib.Path(root) / "traffic.tar"
            path.write_bytes(fixture())
            inode = path.stat().st_ino
            watchdog.clear_offline(path)
            self.assertEqual(path.stat().st_ino, inode)
            self.assertEqual(
                struct.unpack_from("<Q", path.read_bytes(), 1568)[0], 127 | (127 << 7)
            )
            bad = fixture()
            struct.pack_into("<Q", bad, 512, 9000)
            path.write_bytes(bad)
            with self.assertRaises(ValueError):
                watchdog.clear_offline(path)
            self.assertEqual(path.read_bytes(), bad)

    def test_lease_distinguishes_empty_stock_from_stale_effects(self):
        with tempfile.TemporaryDirectory() as root:
            path = pathlib.Path(root) / "journal.json"
            value = {
                "schemaVersion": 1,
                "graphGeneration": "g",
                "phase": "committed",
                "validUntil": 2000,
                "identities": [{"level": 2, "tile": 1, "index": 0}],
            }
            path.write_text(json.dumps(value))
            self.assertTrue(watchdog.lease_allows_serving(path, 1000))
            self.assertFalse(watchdog.lease_allows_serving(path, 2000))
            value["identities"] = []
            path.write_text(json.dumps(value))
            self.assertTrue(watchdog.lease_allows_serving(path, 3000))
            path.write_text("{broken")
            self.assertFalse(watchdog.lease_allows_serving(path, 1000))
            path.unlink()
            self.assertFalse(watchdog.lease_allows_serving(path, 1000))

    def test_lease_state_separates_a_lapsed_lease_from_an_invalid_journal(self):
        with tempfile.TemporaryDirectory() as root:
            path = pathlib.Path(root) / "journal.json"
            value = {
                "schemaVersion": 1,
                "graphGeneration": "g",
                "phase": "committed",
                "validUntil": 2000,
                "identities": [{"level": 2, "tile": 1, "index": 0}],
            }
            path.write_text(json.dumps(value))
            self.assertEqual(watchdog.lease_state(path, 1000), "serve")
            self.assertEqual(watchdog.lease_state(path, 2000), "expired")
            path.write_text(json.dumps({**value, "phase": "pending"}))
            self.assertEqual(watchdog.lease_state(path, 3000), "expired")
            path.write_text(json.dumps({**value, "uncertain": True}))
            self.assertEqual(watchdog.lease_state(path, 1000), "expired")
            path.write_text(json.dumps({**value, "validUntil": 10_000_000}))
            self.assertEqual(watchdog.lease_state(path, 1000), "invalid")
            path.write_text("{broken")
            self.assertEqual(watchdog.lease_state(path, 1000), "invalid")
            path.unlink()
            self.assertEqual(watchdog.lease_state(path, 1000), "invalid")

    def test_an_unchanged_journal_is_parsed_once_for_every_reader(self):
        with tempfile.TemporaryDirectory() as root:
            path = pathlib.Path(root) / "journal.json"
            now = 1_000_000
            value = {
                "schemaVersion": 1,
                "graphGeneration": "g",
                "phase": "committed",
                "uncertain": False,
                "writeId": str(uuid.uuid4()),
                "engineBootId": str(uuid.uuid4()),
                "routingGraphGeneration": "b" * 64,
                "validUntil": now + 100_000,
                "identities": [{"level": 2, "tile": 1, "index": i} for i in range(3)],
            }

            def publish(age_seconds):
                replacement = path.with_suffix(".tmp")
                replacement.write_text(json.dumps(value))
                written = time.time() - age_seconds
                os.utime(replacement, (written, written))
                replacement.replace(path)

            publish(age_seconds=10)
            with patch.object(watchdog.json, "loads", wraps=json.loads) as loads:
                for _ in range(3):
                    self.assertEqual(watchdog.lease_state(path, now), "serve")
                    self.assertEqual(
                        watchdog.proof_journal(path, now)["writeId"], value["writeId"]
                    )
                self.assertEqual(loads.call_count, 1)
                self.assertEqual(watchdog.lease_state(path, now + 200_000), "expired")
                self.assertEqual(loads.call_count, 1)

                value["writeId"] = str(uuid.uuid4())
                publish(age_seconds=5)
                self.assertEqual(
                    watchdog.proof_journal(path, now)["writeId"], value["writeId"]
                )
                self.assertEqual(loads.call_count, 2)

                # Two writes this close together can carry the same timestamp.
                publish(age_seconds=0)
                watchdog.lease_state(path, now)
                watchdog.lease_state(path, now)
                self.assertEqual(loads.call_count, 4)

    def test_a_lapsed_lease_is_cleared_in_place_while_the_engine_serves(self):
        with tempfile.TemporaryDirectory() as root:
            root = pathlib.Path(root)
            tar = root / "traffic.tar"
            tar.write_bytes(fixture())
            inode = tar.stat().st_ino
            state = root / "live-state.json"
            journal = pathlib.Path(str(state) + ".journal.json")
            state.write_text(json.dumps([{"level": 2, "tile": 1, "index": 0}]))
            lapsed = {
                "schemaVersion": 1,
                "graphGeneration": "g",
                "phase": "committed",
                "validUntil": 1000,
                "identities": [{"level": 2, "tile": 1, "index": 0}],
            }
            journal.write_text(json.dumps(lapsed))
            self.assertEqual(watchdog.clear_expired(root, state, journal, 5000), "cleared")
            self.assertEqual(tar.stat().st_ino, inode)
            self.assertEqual(
                struct.unpack_from("<Q", tar.read_bytes(), 1568)[0], 127 | (127 << 7)
            )
            self.assertEqual(json.loads(state.read_text()), [])
            cleared = json.loads(journal.read_text())
            self.assertEqual((cleared["phase"], cleared["identities"]), ("committed", []))
            self.assertTrue(watchdog.lease_allows_serving(journal))
            self.assertFalse(pathlib.Path(str(state) + ".lock").exists())

    def test_a_renewed_lease_or_an_invalid_journal_is_left_alone(self):
        with tempfile.TemporaryDirectory() as root:
            root = pathlib.Path(root)
            tar = root / "traffic.tar"
            tar.write_bytes(fixture())
            state = root / "live-state.json"
            journal = pathlib.Path(str(state) + ".journal.json")
            renewed = {
                "schemaVersion": 1,
                "graphGeneration": "g",
                "phase": "committed",
                "validUntil": 9000,
                "identities": [{"level": 2, "tile": 1, "index": 0}],
            }
            journal.write_text(json.dumps(renewed))
            self.assertEqual(watchdog.clear_expired(root, state, journal, 5000), "renewed")
            self.assertEqual(tar.read_bytes(), bytes(fixture()))
            journal.write_text("{broken")
            self.assertEqual(watchdog.clear_expired(root, state, journal, 5000), "invalid")
            self.assertEqual(tar.read_bytes(), bytes(fixture()))
            self.assertEqual(journal.read_text(), "{broken")

    def test_lease_outlasts_the_two_minute_write_cadence(self):
        with tempfile.TemporaryDirectory() as root:
            path = pathlib.Path(root) / "journal.json"
            now = 1_000_000
            value = {
                "schemaVersion": 1,
                "graphGeneration": "g",
                "phase": "committed",
                "validUntil": now + 300_000,
                "identities": [{"level": 2, "tile": 1, "index": 0}],
            }
            path.write_text(json.dumps(value))
            # The next write is due two minutes on, plus that cycle's own work.
            self.assertTrue(watchdog.lease_allows_serving(path, now))
            self.assertTrue(watchdog.lease_allows_serving(path, now + 125_000))
            value["validUntil"] = now + 301_000
            path.write_text(json.dumps(value))
            self.assertFalse(watchdog.lease_allows_serving(path, now))

    def test_route_proof_lasts_two_minutes_however_long_the_lease(self):
        now = 1_000_000
        boot = str(uuid.uuid4())
        journal = {
            "writeId": str(uuid.uuid4()),
            "routingGraphGeneration": "b" * 64,
            "engineBootId": boot,
            "validUntil": now + 250_000,
        }
        graph = {"engineBootId": boot}
        proof = watchdog.proof_for_request(
            {"requestId": "r", "endpoint": "route", "costing": "auto"},
            journal,
            dict(journal),
            graph,
            dict(graph),
            lambda: True,
            now,
        )
        self.assertEqual(proof["validUntil"], watchdog.iso_timestamp(now + 120_000))
        journal["validUntil"] = now + 60_000
        proof = watchdog.proof_for_request(
            {"requestId": "r", "endpoint": "route", "costing": "auto"},
            journal,
            dict(journal),
            graph,
            dict(graph),
            lambda: True,
            now,
        )
        self.assertEqual(proof["validUntil"], watchdog.iso_timestamp(now + 60_000))

    def test_pending_empty_and_uncertain_journals_are_never_unbounded(self):
        with tempfile.TemporaryDirectory() as root:
            path = pathlib.Path(root) / "journal.json"
            value = {
                "schemaVersion": 1,
                "graphGeneration": "g",
                "phase": "pending",
                "validUntil": 2000,
                "identities": [],
            }
            path.write_text(json.dumps(value))
            self.assertTrue(watchdog.lease_allows_serving(path, 1000))
            self.assertFalse(watchdog.lease_allows_serving(path, 2000))
            value["validUntil"] = 3000
            value["uncertain"] = True
            path.write_text(json.dumps(value))
            # The writer is clearing what it cannot account for, within its lease.
            self.assertTrue(watchdog.lease_allows_serving(path, 1000))
            self.assertFalse(watchdog.lease_allows_serving(path, 3000))
            value["phase"] = "committed"
            path.write_text(json.dumps(value))
            self.assertFalse(watchdog.lease_allows_serving(path, 1000))

    def test_proxy_strips_nonce_and_replaces_backend_proof_for_eligible_route(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                evidence = fixture.write_evidence()
                request_id = str(uuid.uuid4())
                request = {
                    "openmapx_request_id": request_id,
                    "locations": [{"lat": 1, "lon": 2}, {"lat": 3, "lon": 4}],
                    "costing": "auto",
                    "date_time": {"type": 0},
                    "costing_options": {
                        "auto": {"speed_types": ["freeflow", "current"]}
                    },
                }
                status, headers, body = fixture.request(
                    "POST",
                    "/route",
                    json.dumps(request),
                    {
                        "content-type": "application/json",
                        "connection": "x-proxy-private",
                        "x-proxy-private": "secret",
                    },
                )
                self.assertEqual(status, 200)
                self.assertEqual(headers["x-backend"], "yes")
                forwarded = json.loads(fixture.backend.requests[0][3])
                self.assertNotIn("openmapx_request_id", forwarded)
                self.assertEqual(forwarded["locations"], request["locations"])
                forwarded_headers = {
                    key.lower(): value
                    for key, value in fixture.backend.requests[0][2].items()
                }
                self.assertNotIn("x-proxy-private", forwarded_headers)
                response = json.loads(body)
                self.assertEqual(response["trip"], {"status": 0})
                proof = response["openmapx_traffic_proof"]
                self.assertEqual(
                    proof,
                    {
                        "schemaVersion": 1,
                        "requestId": request_id,
                        "writeId": evidence["writeId"],
                        "graphGeneration": evidence["routingGraphGeneration"],
                        "engineBootId": evidence["engineBootId"],
                        "validUntil": watchdog.iso_timestamp(evidence["validUntil"]),
                        "evaluatedAt": proof["evaluatedAt"],
                        "endpoint": "route",
                        "costing": "auto",
                    },
                )
                self.assertTrue(proof["evaluatedAt"].endswith("Z"))
            finally:
                fixture.close()

    def test_proxy_never_proves_ineligible_requests_and_always_strips_backend_proof(
        self,
    ):
        cases = [
            (
                "/route",
                {
                    "costing": "bicycle",
                    "date_time": {"type": 0},
                    "costing_options": {"bicycle": {"speed_types": ["current"]}},
                },
            ),
            (
                "/route",
                {
                    "costing": "auto",
                    "date_time": {"type": 1},
                    "costing_options": {"auto": {"speed_types": ["current"]}},
                },
            ),
            (
                "/route",
                {
                    "costing": "auto",
                    "date_time": {"type": 0},
                    "costing_options": {"auto": {"speed_types": ["freeflow"]}},
                },
            ),
            (
                "/route",
                {
                    "costing": "auto",
                    "date_time": {"type": 0},
                    "costing_options": {
                        "auto": {"speed_types": ["current"], "ignore_closures": True}
                    },
                },
            ),
            (
                "/isochrone",
                {
                    "costing": "auto",
                    "date_time": {"type": 0},
                    "costing_options": {"auto": {"speed_types": ["current"]}},
                },
            ),
        ]
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                fixture.write_evidence()
                for path, request in cases:
                    request["openmapx_request_id"] = str(uuid.uuid4())
                    status, _, body = fixture.request(
                        "POST",
                        path,
                        json.dumps(request),
                        {"content-type": "application/json"},
                    )
                    self.assertEqual(status, 200)
                    self.assertNotIn("openmapx_traffic_proof", json.loads(body), path)
            finally:
                fixture.close()

    def test_proxy_fails_closed_for_nonce_journal_boot_liveness_and_time_errors(self):
        now = int(time.time() * 1000)
        invalid_evidence = [
            {"openmapx_request_id": None},
            {"openmapx_request_id": "not-a-uuid"},
            {"phase": "pending"},
            {"uncertain": True},
            {"validUntil": now - 1},
            {"validUntil": now + 301_000},
            {"writeId": None},
            {"routingGraphGeneration": None},
            {"engineBootId": None},
        ]
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                base = {
                    "openmapx_request_id": str(uuid.uuid4()),
                    "costing": "motorcycle",
                    "date_time": {"type": 0},
                    "costing_options": {"motorcycle": {"speed_types": ["current"]}},
                }
                for changes in invalid_evidence:
                    request = dict(base)
                    if "openmapx_request_id" in changes:
                        request.update(changes)
                        fixture.write_evidence(now=now)
                    else:
                        fixture.write_evidence(now=now, **changes)
                    _, _, body = fixture.request(
                        "POST",
                        "/optimized_route",
                        json.dumps(request),
                        {"content-type": "application/json"},
                    )
                    self.assertNotIn(
                        "openmapx_traffic_proof", json.loads(body), changes
                    )

                evidence = fixture.write_evidence(now=now)
                fixture.engine.write_text(
                    json.dumps({"schemaVersion": 1, "bootId": str(uuid.uuid4())})
                )
                _, _, body = fixture.request(
                    "POST",
                    "/route",
                    json.dumps(base),
                    {"content-type": "application/json"},
                )
                self.assertNotIn("openmapx_traffic_proof", json.loads(body))
                fixture.engine.write_text(
                    json.dumps({"schemaVersion": 1, "bootId": evidence["engineBootId"]})
                )
                fixture.child_alive = False
                _, _, body = fixture.request(
                    "POST",
                    "/route",
                    json.dumps(base),
                    {"content-type": "application/json"},
                )
                self.assertNotIn("openmapx_traffic_proof", json.loads(body))
            finally:
                fixture.close()

    def test_proxy_withholds_proof_when_a_write_races_the_backend_request(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                first = fixture.write_evidence()

                def replace_journal():
                    fixture.write_evidence(
                        boot=first["engineBootId"],
                        graph=first["routingGraphGeneration"],
                    )

                fixture.backend.on_request = replace_journal
                request = {
                    "openmapx_request_id": str(uuid.uuid4()),
                    "costing": "auto",
                    "date_time": {"type": 0},
                    "costing_options": {"auto": {"speed_types": ["current"]}},
                }
                _, _, body = fixture.request(
                    "POST",
                    "/route",
                    json.dumps(request),
                    {"content-type": "application/json"},
                )
                self.assertNotIn("openmapx_traffic_proof", json.loads(body))
            finally:
                fixture.close()

    def test_proxy_brackets_consistent_graph_metadata_and_maintenance_fence(self):
        request = {
            "openmapx_request_id": str(uuid.uuid4()),
            "costing": "auto",
            "date_time": {"type": 0},
            "costing_options": {"auto": {"speed_types": ["current"]}},
        }
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                evidence = fixture.write_evidence()
                fixture.generations.unlink()
                _, _, body = fixture.request("POST", "/route", json.dumps(request))
                self.assertNotIn("openmapx_traffic_proof", json.loads(body))

                fixture.write_evidence(
                    write_id=evidence["writeId"],
                    graph=evidence["routingGraphGeneration"],
                    boot=evidence["engineBootId"],
                )
                generation = json.loads(fixture.generations.read_text())
                generation["extractGeneration"] = "c" * 64
                fixture.generations.write_text(json.dumps(generation))
                _, _, body = fixture.request("POST", "/route", json.dumps(request))
                self.assertNotIn("openmapx_traffic_proof", json.loads(body))

                fixture.write_evidence(
                    write_id=evidence["writeId"],
                    graph=evidence["routingGraphGeneration"],
                    boot=evidence["engineBootId"],
                )
                fixture.maintenance.write_text("{}")
                _, _, body = fixture.request("POST", "/route", json.dumps(request))
                self.assertNotIn("openmapx_traffic_proof", json.loads(body))
            finally:
                fixture.close()

    def test_proxy_withholds_proof_when_graph_metadata_changes_during_request(self):
        request = {
            "openmapx_request_id": str(uuid.uuid4()),
            "costing": "auto",
            "date_time": {"type": 0},
            "costing_options": {"auto": {"speed_types": ["current"]}},
        }
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                fixture.write_evidence()

                def replace_metadata():
                    generation = json.loads(fixture.generations.read_text())
                    generation["completedAt"] = watchdog.iso_timestamp(
                        int(time.time() * 1000) + 1
                    )
                    fixture.generations.write_text(json.dumps(generation))

                fixture.backend.on_request = replace_metadata
                _, _, body = fixture.request("POST", "/route", json.dumps(request))
                self.assertNotIn("openmapx_traffic_proof", json.loads(body))
            finally:
                fixture.close()

    def test_proxy_fails_closed_without_dropping_requests_for_malformed_evidence_roots(
        self,
    ):
        request = {
            "openmapx_request_id": str(uuid.uuid4()),
            "costing": "auto",
            "date_time": {"type": 0},
            "costing_options": {"auto": {"speed_types": ["current"]}},
        }
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                fixture.write_evidence()
                for path in (fixture.journal, fixture.generations, fixture.engine):
                    fixture.write_evidence()
                    path.write_text("[]")
                    status, _, body = fixture.request(
                        "POST", "/route", json.dumps(request)
                    )
                    self.assertEqual(status, 200, path.name)
                    self.assertNotIn(
                        "openmapx_traffic_proof", json.loads(body), path.name
                    )
            finally:
                fixture.close()

    def test_proxy_accepts_a_valid_journal_larger_than_graph_metadata_limit(self):
        request = {
            "openmapx_request_id": str(uuid.uuid4()),
            "costing": "auto",
            "date_time": {"type": 0},
            "costing_options": {"auto": {"speed_types": ["current"]}},
        }
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                fixture.write_evidence(
                    identities=[
                        {"level": 2, "tile": index, "index": 0} for index in range(3000)
                    ]
                )
                self.assertGreater(
                    fixture.journal.stat().st_size, watchdog.MAX_EVIDENCE_BYTES
                )
                status, _, body = fixture.request("POST", "/route", json.dumps(request))
                self.assertEqual(status, 200)
                self.assertIn("openmapx_traffic_proof", json.loads(body))
            finally:
                fixture.close()

    def test_forced_settings_and_changed_links_cannot_rebuild_even_after_repeated_restarts(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            graph_tiles(graph)
            (graph / "valhalla_tiles.tar").write_bytes(b"old")
            (graph / "valhalla.json").write_text("{}")
            pbf = graph / "de.osm.pbf"
            pbf.write_bytes(b"old")
            receipt = graph / watchdog.STREET_RECEIPT
            watchdog.atomic_json(receipt, watchdog.street_inputs(graph))
            original = receipt.read_bytes()
            replacement = graph / "new"
            replacement.write_bytes(b"new")
            replacement.replace(pbf)
            env = {"force_rebuild": "True", "BUILD_ADMINS": "True", "BUILD_TIME_ZONES": "True",
                   "BUILD_ELEVATION": "True", "USE_TILES_IGNORE_PBF": "False"}
            handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
            try:
                for _ in range(2):
                    with patch.dict(os.environ, env):
                        code = watchdog.supervise(
                            ["sh", "-ec", 'test "$use_tiles_ignore_pbf" = True && test "$force_rebuild" = False'],
                            graph, graph / "state")
                    self.assertTrue(receipt.exists(), "Restart withdrew the approved graph receipt")
                    self.assertEqual(receipt.read_bytes(), original)
                    self.assertEqual(code, 0)
                    self.assertEqual(watchdog.street_status(graph), {"state":"changed", "files":["de.osm.pbf"]})
            finally:
                for sig, handler in handlers.items():
                    signal.signal(sig, handler)

    def test_ordinary_entrypoint_requires_a_complete_graph_and_never_uses_image_script(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            (graph / "data.osm.pbf").write_bytes(b"A")
            watchdog.atomic_json(graph / "valhalla.json", {
                "mjolnir": {"tile_extract": str(graph / "valhalla_tiles.tar"),
                            "tile_dir": str(graph / "valhalla_tiles"),
                            "traffic_extract": str(graph / "traffic.tar")},
            })
            with self.assertRaises(RuntimeError):
                watchdog.service_command(graph, {})
            graph_tiles(graph)
            (graph / "valhalla_tiles.tar").write_bytes(fixture())
            with self.assertRaises(RuntimeError):
                watchdog.service_command(graph, {"use_tiles_ignore_pbf": "False"})
            watchdog.atomic_json(graph / watchdog.STREET_RECEIPT, watchdog.street_inputs(graph))
            self.assertEqual(watchdog.service_command(graph, {})[:2],
                             ["valhalla_service", str(graph / "valhalla.json")])
            archive = graph / "valhalla_tiles.tar"
            archive.unlink()
            with self.assertRaises(RuntimeError):
                watchdog.service_command(graph, {})
            archive.write_bytes(fixture()[:1024])
            with self.assertRaises(RuntimeError):
                watchdog.service_command(graph, {})
            archive.write_bytes(fixture())
            watchdog.atomic_json(graph / "valhalla.json", {
                "mjolnir": {"tile_extract": str(graph / "foreign.tar")},
            })
            with self.assertRaises(RuntimeError):
                watchdog.service_command(graph, {})

    def test_a_changed_release_configuration_serves_the_existing_graph(self):
        release = pathlib.Path(__file__).parent.parent / "config" / "valhalla.json"
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            (graph / "data.osm.pbf").write_bytes(b"A")
            graph_tiles(graph)
            (graph / "valhalla_tiles.tar").write_bytes(fixture())
            watchdog.atomic_json(graph / watchdog.STREET_RECEIPT, watchdog.street_inputs(graph))
            config = graph / "valhalla.json"
            config.write_bytes(release.read_bytes())
            with self.assertRaises(RuntimeError):
                watchdog.service_command(graph, {})

            def merge(command, **_):
                self.assertEqual(command, ["valhalla_build_config", "--merge-config", str(config)])
                merged = json.loads(config.read_text())
                merged["mjolnir"].update(tile_extract="/data/valhalla/tiles.tar",
                                         admin="/data/valhalla/admin.sqlite",
                                         timezone="/data/valhalla/tz_world.sqlite")
                merged["loki"]["actions"] = ["route"]
                return Mock(stdout=json.dumps(merged).encode())

            with patch.object(watchdog.subprocess, "run", side_effect=merge) as run:
                watchdog.complete_config(graph)
                watchdog.complete_config(graph)
            run.assert_called_once()
            self.assertEqual(watchdog.service_command(graph, {})[1], str(config))
            served = json.loads(config.read_text())
            self.assertEqual(served["loki"]["actions"], ["route"])
            self.assertEqual(served["mjolnir"]["admin"], str(graph / "admins.sqlite"))
            self.assertEqual(served["mjolnir"]["timezone"], str(graph / "timezones.sqlite"))
            self.assertEqual(served["service_limits"]["motorcycle"]["max_distance"], 5_000_000)

    def test_a_restart_repeats_a_configuration_write_that_was_cut_short(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            config = graph / "valhalla.json"
            finished = {"mjolnir": {"tile_extract": str(graph / "valhalla_tiles.tar")}}

            dump = json.dump

            def fill_the_disk(value, output, **options):
                if str(output.name) != str(config):
                    return dump(value, output, **options)
                output.write(json.dumps(value)[:20])
                raise OSError("No space left on device")

            config.write_text("{}")
            with patch.object(watchdog.json, "dump", side_effect=fill_the_disk):
                with self.assertRaises(OSError):
                    watchdog.write_config(graph, finished)
            with self.assertRaises(ValueError):
                json.loads(config.read_text())

            inode = config.stat().st_ino
            watchdog.complete_config(graph)
            self.assertEqual(json.loads(config.read_text()), finished)
            self.assertEqual(config.stat().st_ino, inode)

            # A newer file from render wins over what an earlier start left behind.
            watchdog.atomic_json(graph / watchdog.PENDING_CONFIG, {"stale": True})
            watchdog.complete_config(graph)
            self.assertEqual(json.loads(config.read_text()), finished)
            self.assertFalse((graph / watchdog.PENDING_CONFIG).exists())

    def test_streets_activate_after_a_configuration_write_that_was_cut_short(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            finished = {"mjolnir": {}, "additional_data": {}}
            (graph / "valhalla.json").write_text('{"mjolnir"')
            watchdog.atomic_json(graph / watchdog.PENDING_CONFIG, finished)
            (graph / "road.pbf").write_bytes(b"A")
            deadline = int(time.time()*1000)+60000
            preview = watchdog.activation_preview(graph, {}, "a", deadline)

            def build(stage, env, until):
                self.assertEqual(json.loads((stage / "valhalla.json").read_text()), finished)
                graph_tiles(stage)
                (stage / "valhalla_tiles.tar").write_bytes(b"A")

            with patch.object(watchdog, "build_staged_graph", side_effect=build):
                watchdog.activate_streets(graph, graph / "state", {}, "a", preview["approval"], deadline)
            self.assertEqual(watchdog.street_status(graph)["state"], "current")
            self.assertEqual(watchdog.read_json(graph / watchdog.CLEAN_RECEIPT)["digest"],
                             watchdog.tile_generation(graph / "valhalla_tiles"))
            self.assertEqual(json.loads((graph / "valhalla.json").read_text()), finished)

    def test_external_tiles_do_not_claim_a_managed_graph_or_authorize_its_replacement(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            (graph / "road.pbf").write_bytes(b"old")
            watchdog.atomic_json(graph / watchdog.STREET_RECEIPT, watchdog.street_inputs(graph))
            with patch.dict(os.environ, {"USE_TILES_IGNORE_PBF": "True"}):
                self.assertEqual(watchdog.street_status(graph)["state"], "unknown")
                with self.assertRaises(ValueError):
                    watchdog.activation_preview(graph, watchdog.image_environment(os.environ), "a", 1)

    def test_interrupted_publication_cannot_admit_partial_tiles_or_replay_approval(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            (graph / "valhalla.json").write_text('{"mjolnir":{},"additional_data":{}}')
            graph_tiles(graph)
            (graph / "valhalla_tiles.tar").write_bytes(b"A")
            pbf = graph / "road.pbf"
            pbf.write_bytes(b"A")
            watchdog.atomic_json(graph / watchdog.STREET_RECEIPT, watchdog.street_inputs(graph))
            pbf.unlink()
            pbf.write_bytes(b"BB")
            deadline = int(time.time()*1000)+60000
            preview = watchdog.activation_preview(graph, {}, "a", deadline)
            def activate():
                watchdog.activate_streets(graph, graph / "state", {}, "a", preview["approval"], deadline)

            def build(stage, env, until):
                self.assertTrue((stage / "road.pbf").samefile(pbf))
                graph_tiles(stage)
                (stage / "valhalla_tiles.tar").write_bytes(b"BB")

            for env, revision in [({"build_admins":"True"}, "a"), ({}, "b")]:
                with self.assertRaises(ValueError):
                    watchdog.activate_streets(graph, graph / "state", env, revision, preview["approval"], deadline)
            with patch.object(watchdog, "build_staged_graph", side_effect=build), patch.object(
                    pathlib.Path, "rename", side_effect=OSError("publication interrupted")):
                with self.assertRaises(OSError):
                    activate()
            self.assertEqual(watchdog.street_status(graph)["state"], "unknown")
            with self.assertRaises(ValueError):
                watchdog.service_command(graph, {})
            with self.assertRaises(ValueError):
                activate()
            self.assertEqual(watchdog.activation_preview(graph, {}, "a", deadline)["previous"], "publishing")

    def test_failed_stage_retains_previous_graph_and_does_not_consume_a_later_replacement(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            (graph / "valhalla.json").write_text("{}")
            pbf = graph / "road.pbf"
            pbf.write_bytes(b"A")
            original = watchdog.street_inputs(graph)
            watchdog.atomic_json(graph / watchdog.STREET_RECEIPT, original)
            pbf.unlink()
            pbf.write_bytes(b"BB")
            deadline = int(time.time()*1000)+60000
            preview = watchdog.activation_preview(graph, {}, "a", deadline)
            def supersede(stage, env, until):
                pbf.unlink()
                pbf.write_bytes(b"CCC")
                self.assertEqual((stage / "road.pbf").read_bytes(), b"BB")
            with patch.object(watchdog, "build_staged_graph", side_effect=supersede):
                with self.assertRaises(ValueError):
                    watchdog.activate_streets(graph, graph / "state", {}, "a", preview["approval"], deadline)
            self.assertEqual(watchdog.street_receipt(graph), original)
            self.assertEqual(watchdog.street_status(graph)["state"], "changed")
            after = watchdog.activation_preview(graph, {}, "a", deadline)
            self.assertEqual(after["previous"], "failed")
            self.assertGreater(after["startedAt"], 0)

    def test_builder_never_consumes_a_transient_replacement_while_pinning_inputs(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            (graph / "valhalla.json").write_text("{}")
            pbf = graph / "road.pbf"
            pbf.write_bytes(b"B")
            saved = graph / "saved"
            saved.hardlink_to(pbf)
            deadline = int(time.time()*1000)+60000
            preview = watchdog.activation_preview(graph, {}, "a", deadline)
            original = watchdog.street_inputs
            def race(directory):
                observed = original(directory)
                if directory == graph and saved.exists() and pbf.read_bytes() == b"B":
                    pbf.unlink()
                    pbf.write_bytes(b"CC")
                return observed
            link = os.link
            def restore(*args, **kwargs):
                link(*args, **kwargs)
                saved.replace(pbf)
            with patch.object(watchdog, "street_inputs", side_effect=race), patch.object(
                    os, "link", side_effect=restore), patch.object(
                    watchdog, "build_staged_graph", side_effect=AssertionError("unapproved input")):
                with self.assertRaises(ValueError):
                    watchdog.activate_streets(graph, graph / "state", {}, "a", preview["approval"], deadline)

    def test_a_configuration_changed_while_pinning_inputs_starts_no_build(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            (graph / "valhalla.json").write_text("{}")
            (graph / "road.pbf").write_bytes(b"A")
            deadline = int(time.time()*1000)+60000
            preview = watchdog.activation_preview(graph, {}, "a", deadline)
            link = os.link
            def change(*args, **kwargs):
                link(*args, **kwargs)
                (graph / "valhalla.json").write_text('{"service_limits":{}}')
            with patch.object(os, "link", side_effect=change), patch.object(
                    watchdog, "build_staged_graph", side_effect=AssertionError("changed configuration")):
                with self.assertRaises(ValueError):
                    watchdog.activate_streets(graph, graph / "state", {}, "a", preview["approval"], deadline)
            self.assertEqual(watchdog.street_status(graph)["state"], "unknown")
            self.assertFalse((graph / watchdog.STREET_ATTEMPT).exists())

    def test_activation_cannot_change_a_traffic_request(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            (graph / "valhalla.json").write_text("{}")
            (graph / "road.pbf").write_bytes(b"BB")
            deadline = int(time.time()*1000)+60000
            preview = watchdog.activation_preview(graph, {}, "a", deadline)
            watchdog.atomic_json(graph / ".traffic-request.json", {
                "operationId":"a"*64, "plan":"rebuild-extract", "expectedGeneration":None,
                "deadlineAt":1,
            })
            with patch.object(watchdog, "build_staged_graph", side_effect=AssertionError):
                with self.assertRaises(ValueError):
                    watchdog.activate_streets(graph, graph / "state", {}, "a", preview["approval"], deadline)
            self.assertFalse((graph / ".traffic-result.json").exists())
            self.assertFalse((graph / watchdog.STREET_ATTEMPT).exists())

    def test_only_the_loaded_street_archive_can_attest_a_boundary(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                graph = pathlib.Path(root)
                (graph / "a.pbf").write_bytes(b"A")
                archive = graph / "valhalla_tiles.tar"
                archive.write_bytes(b"first")
                (graph / "valhalla.json").write_text("{}")
                inputs = watchdog.street_inputs(graph)
                watchdog.atomic_json(graph / watchdog.STREET_RECEIPT, inputs)
                boundary = json.dumps([[hashlib.sha256(b"A").hexdigest()], [{"outer":[[[1,0],[4,0],[4,2],[1,0]]],"exclusions":[]}]])
                (graph / watchdog.STREET_CANDIDATE).write_text(boundary)
                watchdog.publish_street_coverage(graph, graph, inputs)
                def status():
                    return json.loads(fixture.request("GET", "/status")[2])["openmapx_osm"]
                self.assertNotIn("coverage", status())
                boot = watchdog.street_identity(graph)
                fixture.proxy.street_proof = watchdog.confirm_street_archive(graph, boot)
                proof = status()["coverage"]
                self.assertEqual(proof["artifactDigest"], hashlib.sha256(b"first").hexdigest())
                self.assertEqual(proof["boundaryDigest"], hashlib.sha256(boundary.encode()).hexdigest())
                (graph / "a.pbf").write_bytes(b"B")
                self.assertEqual(status()["state"], "changed")
                self.assertEqual(status()["coverage"], proof)
                reboot = watchdog.confirm_street_archive(graph, boot)
                self.assertNotEqual(proof["generation"], reboot[1]["generation"])
                archive.write_bytes(b"other")
                self.assertNotIn("coverage", status())
                self.assertIsNone(watchdog.confirm_street_archive(graph, watchdog.street_identity(graph)))
                watchdog.publish_street_coverage(graph, graph, watchdog.street_inputs(graph))
                self.assertIsNone(watchdog.confirm_street_archive(graph, watchdog.street_identity(graph)))
            finally:
                fixture.close()

    def test_status_reports_verified_street_inputs_only(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                fixture.backend.response_body = b'{"tileset_last_modified":42,"openmapx_osm":{"state":"current"}}'
                status, _, body = fixture.request("GET", "/status")
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(body)["openmapx_osm"]["state"], "unknown")
            finally:
                fixture.close()

    def test_proxy_forwards_get_status_and_backend_http_errors(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                fixture.backend.response_status = 429
                fixture.backend.response_body = (
                    b'{"error":"busy","openmapx_traffic_proof":{"forged":true}}'
                )
                fixture.backend.response_headers = [
                    ("connection", "x-backend-private"),
                    ("x-backend-private", "secret"),
                ]
                status, headers, body = fixture.request("GET", "/status?verbose=true")
                self.assertEqual(status, 429)
                self.assertEqual(headers["x-backend"], "yes")
                self.assertNotIn("x-backend-private", headers)
                self.assertEqual(json.loads(body), {"error": "busy"})
                self.assertEqual(
                    fixture.backend.requests[0][:2], ("GET", "/status?verbose=true")
                )
            finally:
                fixture.close()

    def test_proxy_rejects_oversized_requests(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                status, _, _ = fixture.request(
                    "POST",
                    "/route",
                    b"x",
                    {"content-length": str(watchdog.MAX_REQUEST_BYTES + 1)},
                )
                self.assertEqual(status, 413)
            finally:
                fixture.close()

    def test_proxy_rejects_requests_while_capacity_is_occupied(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root, max_concurrency=1, timeout=3)
            entered = threading.Event()
            release = threading.Event()
            responses = []
            fixture.backend.on_request = lambda: (entered.set(), release.wait(3))
            first = threading.Thread(
                target=lambda: responses.append(fixture.request("GET", "/status")),
                daemon=True,
            )
            try:
                first.start()
                self.assertTrue(entered.wait(1))
                status, _, _ = fixture.request("GET", "/status")
                self.assertEqual(status, 503)
                release.set()
                first.join(timeout=2)
                self.assertFalse(first.is_alive())
                self.assertEqual(responses[0][0], 200)
            finally:
                release.set()
                first.join(timeout=2)
                fixture.close()

    def test_proxy_bounds_backend_response_time(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root, timeout=0.05)
            try:
                fixture.backend.delay = 0.2
                status, _, _ = fixture.request("GET", "/status")
                self.assertEqual(status, 504)
            finally:
                fixture.close()

    def test_proxy_reports_backend_failure(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            fixture.backend.shutdown()
            fixture.backend.server_close()
            fixture.threads[0].join(timeout=2)
            try:
                status, _, body = fixture.request("GET", "/status")
                self.assertEqual(status, 502)
                self.assertEqual(
                    json.loads(body)["error"], "routing_backend_unavailable"
                )
            finally:
                fixture.proxy.shutdown()
                fixture.proxy.server_close()
                fixture.threads[1].join(timeout=2)

    def test_slow_clients_are_bounded_and_capacity_recovers_after_timeout(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root, max_concurrency=1, client_timeout=0.1)
            slow = socket.create_connection(fixture.proxy.server_address, timeout=2)
            try:
                slow.sendall(
                    b"POST /route HTTP/1.1\r\nHost: localhost\r\nContent-Length: 10\r\n\r\n{"
                )
                status, _, _ = fixture.request("GET", "/status")
                self.assertEqual(status, 503)
                response = slow.recv(4096)
                self.assertIn(b" 408 ", response)
                slow.close()
                deadline = time.monotonic() + 2
                while True:
                    status, _, _ = fixture.request("GET", "/status")
                    if status != 503 or time.monotonic() >= deadline:
                        break
                    time.sleep(0.01)
                self.assertEqual(status, 200)
            finally:
                slow.close()
                fixture.close()

    def test_truncated_client_receives_bad_request(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root, max_concurrency=1, client_timeout=0.1)
            try:
                with socket.create_connection(
                    fixture.proxy.server_address, timeout=2
                ) as truncated:
                    truncated.sendall(
                        b"POST /route HTTP/1.1\r\nHost: localhost\r\nContent-Length: 10\r\n\r\n{}"
                    )
                    truncated.shutdown(socket.SHUT_WR)
                    response = truncated.recv(4096)
                    self.assertIn(b" 400 ", response)
            finally:
                fixture.close()

    @unittest.skipUnless(
        all(shutil.which(tool) for tool in ("find", "sort", "xargs", "sha256sum")),
        "needs the maintenance authority's tools",
    )
    def test_tile_generation_matches_the_maintenance_authority(self):
        with tempfile.TemporaryDirectory() as root:
            tiles = graph_tiles(root)
            (tiles / "2" / "000" / "way_edges.txt").write_bytes(b"nested map")
            (tiles / "0" / "link.gph").symlink_to(tiles / "0" / "003" / "196.gph")
            authority = subprocess.run(
                [
                    "sh",
                    "-ceu",
                    'find "$1" -type f ! -name way_edges.txt -print0 | sort -z'
                    " | xargs -0 sha256sum | sha256sum | cut -d ' ' -f1",
                    "sh",
                    str(tiles),
                ],
                capture_output=True,
                check=True,
                env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin"},
            ).stdout.decode().strip()
            self.assertRegex(authority, "^[0-9a-f]{64}$")
            self.assertEqual(watchdog.tile_generation(tiles), authority)

    def test_tile_generation_refuses_what_it_cannot_compare(self):
        with tempfile.TemporaryDirectory() as root:
            tiles = pathlib.Path(root) / "valhalla_tiles"
            tiles.mkdir()
            with self.assertRaises(ValueError):
                watchdog.tile_generation(tiles)
            (tiles / "back\\slash.gph").write_bytes(b"x")
            with self.assertRaises(ValueError):
                watchdog.tile_generation(tiles)

    def test_an_uncoordinated_start_restores_the_manifest_of_unchanged_tiles(self):
        with tempfile.TemporaryDirectory() as root:
            root = pathlib.Path(root)
            generation = watchdog.tile_generation(graph_tiles(root))
            generations = root / "traffic-generations.json"
            generations.write_text(json.dumps(manifest(generation)))
            raw = generations.read_bytes()
            self.assertTrue(watchdog.set_aside_generations(root))
            self.assertFalse(generations.exists())
            polls = iter([False, False, True])
            self.assertEqual(
                watchdog.reattest_generations(
                    root, lambda: next(polls), lambda: True, poll_seconds=0
                ),
                "restored",
            )
            self.assertEqual(generations.read_bytes(), raw)
            self.assertFalse((root / watchdog.UNVERIFIED_GENERATIONS).exists())

    def test_rebuilt_tiles_or_a_bad_manifest_drop_the_withdrawn_proof(self):
        for case in ("changed", "invalid", "unverifiable"):
            with tempfile.TemporaryDirectory() as root:
                root = pathlib.Path(root)
                tiles = graph_tiles(root)
                generation = watchdog.tile_generation(tiles)
                value = manifest(generation)
                if case == "changed":
                    (tiles / "0" / "003" / "196.gph").write_bytes(b"rebuilt")
                elif case == "invalid":
                    value["extractGeneration"] = "c" * 64
                else:
                    shutil.rmtree(tiles)
                (root / "traffic-generations.json").write_text(json.dumps(value))
                self.assertTrue(watchdog.set_aside_generations(root))
                self.assertEqual(
                    watchdog.reattest_generations(root, lambda: True, lambda: True), case
                )
                self.assertFalse((root / "traffic-generations.json").exists())
                self.assertFalse((root / watchdog.UNVERIFIED_GENERATIONS).exists())

    def test_a_stopped_engine_or_maintenance_leaves_the_withdrawn_proof_to_the_next_start(
        self,
    ):
        with tempfile.TemporaryDirectory() as root:
            root = pathlib.Path(root)
            generation = watchdog.tile_generation(graph_tiles(root))
            (root / "traffic-generations.json").write_text(json.dumps(manifest(generation)))
            self.assertTrue(watchdog.set_aside_generations(root))
            unverified = root / watchdog.UNVERIFIED_GENERATIONS
            self.assertEqual(
                watchdog.reattest_generations(root, lambda: False, lambda: False), "stopped"
            )
            self.assertTrue(unverified.exists())
            (root / ".traffic-maintenance.json").write_text("{}")
            self.assertEqual(
                watchdog.reattest_generations(root, lambda: True, lambda: True), "stopped"
            )
            self.assertTrue(unverified.exists())
            self.assertFalse((root / "traffic-generations.json").exists())
            # An interrupted start's withdrawn manifest is checked by the next one.
            (root / ".traffic-maintenance.json").unlink()
            self.assertTrue(watchdog.set_aside_generations(root))
            self.assertEqual(
                watchdog.reattest_generations(root, lambda: True, lambda: True), "restored"
            )

    def test_an_ordinary_start_withdraws_before_launch_and_refuses_a_foreign_fence(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            state = graph / "state"
            generation = watchdog.tile_generation(graph_tiles(graph))
            generations = graph / watchdog.GENERATIONS_MANIFEST
            watchdog.atomic_json(generations, manifest(generation))
            fence = graph / watchdog.MAINTENANCE_FENCE
            fence.write_text("{}")
            with self.assertRaises(RuntimeError):
                watchdog.supervise(["false"], graph, state)
            self.assertTrue(generations.exists())
            fence.unlink()
            handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
            try:
                with patch.object(watchdog, "backend_serving", return_value=False):
                    self.assertEqual(watchdog.supervise(
                        ["test", "!", "-e", str(generations)], graph, state), 0)
            finally:
                for sig, handler in handlers.items():
                    signal.signal(sig, handler)
            self.assertTrue((graph / watchdog.UNVERIFIED_GENERATIONS).exists())

    def test_invalid_requests_cannot_take_the_committed_manifest_shortcut(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            generation = watchdog.tile_generation(graph_tiles(graph))
            path = graph / ".traffic-request.json"
            for bad in ({"plan": "unknown"}, {"expectedGeneration": 7},
                        {"plan": "apply-predicted-and-rebuild"},
                        {"plan": "apply-predicted-and-rebuild", "preparedGeneration": "../other"},
                        {"preparedGeneration": None}, {"deadlineAt": "tomorrow"},
                        {"plan": "refreshWaysToEdges", "preparedGeneration": str(uuid.uuid4())}):
                operation = uuid.uuid4().hex * 2
                watchdog.atomic_json(graph / watchdog.GENERATIONS_MANIFEST,
                                     dict(manifest(generation), operationId=operation))
                request = dict(operationId=operation, plan="rebuild-extract",
                               expectedGeneration=generation, deadlineAt=int(time.time()*1000)+60000)
                watchdog.atomic_json(path, {**request, **bad})
                self.assertIsNone(watchdog.pending_request(graph))
                result = watchdog.read_json(graph / ".traffic-result.json")
                self.assertEqual(result["operationId"], operation)
                self.assertFalse(result["ok"])
            for raw in ("{", "[]", "{}", '{"operationId": 1}', '{"operationId": "bad"}'):
                path.write_text(raw)
                self.assertIsNone(watchdog.pending_request(graph))

    def test_expiry_wins_before_fence_confirmation_even_if_watchdog_restarts(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            graph_tiles(graph)
            request = dict(operationId="a"*64, plan="rebuild-extract",
                           expectedGeneration=None, deadlineAt=int(time.time()*1000)+60000)
            path = graph / ".traffic-request.json"
            fence = graph / watchdog.MAINTENANCE_FENCE
            previous = graph / ".traffic-previous"
            previous.mkdir()
            (graph / "traffic.tar").write_bytes(b"untouched")
            atomic = watchdog.atomic_json

            def withdraw(target, value):
                if target == fence:
                    atomic(path, dict(request, withdrawn=True))
                atomic(target, value)

            atomic(path, request)
            with patch.object(watchdog, "atomic_json", withdraw), patch.object(
                    subprocess, "run", side_effect=AssertionError("unexpected tool")):
                self.assertFalse(watchdog.rebuild(graph, request, graph / "state"))
            self.assertFalse(fence.exists())
            self.assertTrue(previous.exists())
            self.assertEqual((graph / "traffic.tar").read_bytes(), b"untouched")
            self.assertFalse((graph / ".traffic-result.json").exists())
            atomic(fence, dict(request, admitting=True))
            with patch.object(watchdog, "serve", return_value=0):
                self.assertEqual(watchdog.supervise(["false"], graph, graph / "state"), 0)
            self.assertFalse(fence.exists())
            self.assertIsNone(watchdog.pending_request(graph))

    def test_confirmed_fence_resumes_after_withdrawal_and_unreadable_result(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            generation = watchdog.tile_generation(graph_tiles(graph))
            request = dict(operationId="a"*64, plan="rebuild-extract",
                           expectedGeneration=None, deadlineAt=1)
            fence = graph / watchdog.MAINTENANCE_FENCE
            watchdog.atomic_json(fence, request)
            watchdog.atomic_json(graph / ".traffic-request.json", dict(request, withdrawn=True))
            watchdog.atomic_json(graph / watchdog.GENERATIONS_MANIFEST,
                                 dict(manifest(generation), operationId=request["operationId"]))
            result = graph / ".traffic-result.json"
            result.write_text("{")
            self.assertEqual(watchdog.pending_request(graph), request)
            watchdog.finish_request(graph, request, False)
            self.assertIsNone(watchdog.pending_request(graph))
            result.unlink()  # operator retries the same fenced request
            handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
            try:
                with patch.object(watchdog, "backend_serving", return_value=True), patch.object(
                        subprocess, "run", side_effect=AssertionError("repeated tools")):
                    self.assertEqual(watchdog.supervise(["true"], graph, graph / "state"), 0)
            finally:
                for sig, handler in handlers.items():
                    signal.signal(sig, handler)
            self.assertFalse(fence.exists())
            self.assertTrue(watchdog.read_json(result)["ok"])

    def test_expired_request_is_refused_unless_already_fenced(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            request = dict(operationId="f"*64, plan="rebuild-extract",
                           expectedGeneration=None, deadlineAt=1)
            watchdog.atomic_json(graph / ".traffic-request.json", request)
            watchdog.atomic_json(graph / watchdog.MAINTENANCE_FENCE, request)
            self.assertEqual(watchdog.pending_request(graph), request)
            (graph / watchdog.MAINTENANCE_FENCE).unlink()
            self.assertIsNone(watchdog.pending_request(graph))
            self.assertFalse(watchdog.read_json(graph / ".traffic-result.json")["ok"])

    def test_a_crash_after_manifest_publication_skips_tools_but_requires_health(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            generation = watchdog.tile_generation(graph_tiles(graph))
            request = {"operationId": "c" * 64, "plan": "rebuild-extract",
                       "expectedGeneration": None, "deadlineAt": int(time.time()*1000)+60000}
            watchdog.atomic_json(graph / ".traffic-request.json", request)
            watchdog.atomic_json(graph / watchdog.MAINTENANCE_FENCE, request)
            watchdog.atomic_json(graph / watchdog.GENERATIONS_MANIFEST,
                                 dict(manifest(generation), operationId=request["operationId"]))
            handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
            try:
                with patch.object(watchdog, "backend_serving", return_value=False), patch.object(
                    subprocess, "run", side_effect=AssertionError("tools repeated")
                ):
                    with self.assertRaisesRegex(RuntimeError, "healthy"):
                        watchdog.supervise(["false"], graph, graph / "state")
            finally:
                for sig, handler in handlers.items():
                    signal.signal(sig, handler)
            self.assertTrue((graph / watchdog.MAINTENANCE_FENCE).exists())
            self.assertFalse(watchdog.read_json(graph / ".traffic-result.json")["ok"])

    def test_pending_online_refresh_runs_beside_one_engine_until_disable(self):
        self.online_refresh(False)

    def test_failed_online_refresh_restores_map_even_after_a_crash(self):
        self.online_refresh(True)

    def online_refresh(self, fail):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            tiles = graph_tiles(graph)
            request = {"operationId": "e" * 64, "plan": "refreshWaysToEdges",
                       "expectedGeneration": None, "deadlineAt": int(time.time()*1000)+60000}
            watchdog.atomic_json(graph / ".traffic-request.json", request)
            if fail:
                (graph / ".traffic-way-edges.previous").write_text("original")
                (tiles / "way_edges.txt").write_text("partial from crash")
            tool = graph / "valhalla_ways_to_edges"
            tool.write_text(
                '#!/bin/sh\nset -eu\ncd "$(dirname "$2")"\n'
                "test ! -e .traffic-maintenance.json\n"
                "cp traffic-engine.json observed.json\n"
                + ("cat valhalla_tiles/way_edges.txt > before.txt\necho partial > valhalla_tiles/way_edges.txt\nexit 1\n"
                   if fail else "echo 42,1,1 > valhalla_tiles/way_edges.txt\n")
            )
            tool.chmod(0o700)
            handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
            try:
                with patch.dict(os.environ, PATH=root + os.pathsep + os.environ["PATH"]), patch.object(
                    watchdog, "backend_serving", return_value=True
                ):
                    code = watchdog.supervise(
                        ["sh", "-c", 'cd "$1"; for i in $(seq 1 12); do '
                         'if test -f .traffic-result.json; then touch .traffic-disable.json; fi; '
                         'sleep 1; done', "engine", root],
                        graph, graph / "state")
            finally:
                for sig, handler in handlers.items():
                    signal.signal(sig, handler)
            self.assertEqual(code, 78)
            self.assertEqual(watchdog.read_json(graph / ".traffic-result.json")["ok"], not fail)
            if fail:
                self.assertEqual((graph / "before.txt").read_text(), "original")
            self.assertEqual((tiles / "way_edges.txt").read_text(), "original" if fail else "42,1,1\n")
            self.assertFalse((graph / ".traffic-way-edges.previous").exists())
            self.assertEqual(watchdog.read_json(graph / "observed.json"),
                             watchdog.read_json(graph / "traffic-engine.json"))

    def test_pending_rebuild_at_start_precedes_admission_and_is_not_repeated(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            tiles = graph_tiles(graph)
            request = {"operationId": "a" * 64, "plan": "rebuild-extract",
                       "expectedGeneration": None, "deadlineAt": int(time.time()*1000)+60000}
            watchdog.atomic_json(graph / ".traffic-request.json", request)
            (graph / "traffic.tar").write_bytes(b"interrupted")
            tools = []

            def tool(argv, **kwargs):
                tools.append(argv[0])
                self.assertTrue((graph / ".traffic-maintenance.json").exists())
                if argv[0] == "valhalla_build_extract":
                    (graph / "traffic.tar").write_bytes(fixture())
                else:
                    (tiles / "way_edges.txt").write_text("1,2\n")

            handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
            try:
                with patch.object(subprocess, "run", tool), patch.object(
                    watchdog, "backend_serving", return_value=True
                ):
                    self.assertEqual(watchdog.supervise(
                        ["sh", "-c", 'test "$use_tiles_ignore_pbf" = True'],
                        graph, graph / "state"), 0)
            finally:
                for sig, handler in handlers.items():
                    signal.signal(sig, handler)
            self.assertEqual(tools, ["valhalla_build_extract", "valhalla_ways_to_edges"])
            result = watchdog.read_json(graph / ".traffic-result.json")
            self.assertEqual(result["operationId"], request["operationId"])
            self.assertTrue(result["ok"])
            self.assertEqual(result["graphGeneration"], watchdog.tile_generation(tiles))
            self.assertFalse((graph / ".traffic-maintenance.json").exists())
            self.assertIsNone(watchdog.pending_request(graph))

    def test_predicted_inputs_checked_before_stopping_the_engine(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            generation = watchdog.tile_generation(graph_tiles(graph))
            watchdog.atomic_json(graph / watchdog.GENERATIONS_MANIFEST, manifest(generation))
            prepared = str(uuid.uuid4())
            csv = graph / "predicted-csv" / prepared
            csv.mkdir(parents=True)
            marker = csv / ".empty"
            marker.touch()
            request = {"plan": "apply-predicted-and-rebuild", "preparedGeneration": prepared,
                       "expectedGeneration": generation, "deadlineAt": int(time.time()*1000)+60000}

            def offer():
                request["operationId"] = hashlib.sha256(os.urandom(8)).hexdigest()
                watchdog.atomic_json(graph / ".traffic-request.json", request)
                return watchdog.pending_request(graph)

            def refused():
                self.assertIsNone(offer())
                result = watchdog.read_json(graph / ".traffic-result.json")
                self.assertEqual(result["operationId"], request["operationId"])
                self.assertIs(result["ok"], False)
                self.assertFalse((graph / watchdog.MAINTENANCE_FENCE).exists())
                self.assertFalse(csv.exists())
                csv.mkdir()
                marker.touch()

            refused()
            watchdog.retain_clean_tiles(graph, graph)
            receipt = graph / watchdog.CLEAN_RECEIPT
            watchdog.atomic_json(receipt, {})
            refused()
            watchdog.atomic_json(receipt, {"digest": "9"*64})
            refused()
            watchdog.atomic_json(receipt, {"digest": generation})
            marker.unlink()
            refused()
            # A fully prepared, still timely offer from an older Data Manager
            # cannot establish that its contributors are still allowed.
            marker.unlink()
            (csv / "196.csv").write_text("0/196/1,70,30,profile")
            unverified = graph / watchdog.UNVERIFIED_GENERATIONS
            unverified.touch()
            self.assertIsNone(offer())
            self.assertTrue(csv.exists())
            unverified.unlink()
            refused()
            self.assertEqual(offer(), request)
            # Recheck after the stop in case the graph changed since admission.
            marker.unlink()
            (csv / "196.csv").write_text("0/196/1,70,30,profile")
            with self.assertRaisesRegex(ValueError, "permission"):
                watchdog.rebuild(graph, request, graph / "state")
            self.assertFalse((graph / watchdog.MAINTENANCE_FENCE).exists())
            (csv / "196.csv").unlink()
            marker.touch()
            receipt.unlink()
            with self.assertRaisesRegex(ValueError, "clean"):
                watchdog.rebuild(graph, request, graph / "state")

    def test_interrupted_legacy_prediction_recovery_and_withdrawal(self):
        with tempfile.TemporaryDirectory() as root:
            graph = pathlib.Path(root)
            tiles = graph_tiles(graph)
            tile = tiles / "0/003/196.gph"
            generation = watchdog.tile_generation(tiles)
            watchdog.atomic_json(graph / watchdog.GENERATIONS_MANIFEST, manifest(generation))
            watchdog.atomic_json(graph / "valhalla.json", {"mjolnir": {}})
            (graph / "traffic.tar").write_bytes(fixture())
            (graph / "valhalla_tiles.tar").write_bytes(b"clean")
            (graph / "a.pbf").write_bytes(b"A")
            inputs = watchdog.street_inputs(graph)
            watchdog.atomic_json(graph / watchdog.STREET_RECEIPT, inputs)
            boundary = json.dumps([[hashlib.sha256(b"A").hexdigest()], [[]]])
            (graph / watchdog.STREET_CANDIDATE).write_text(boundary)
            watchdog.publish_street_coverage(graph, graph, inputs)
            prepared = str(uuid.uuid4())
            csv = graph / "predicted-csv" / prepared
            csv.mkdir(parents=True)
            data = csv / "196.csv"
            data.write_text("A")
            request = {"operationId": "b" * 64, "plan": "apply-predicted-and-rebuild",
                       "preparedGeneration": prepared, "expectedGeneration": generation,
                       "deadlineAt": int(time.time()*1000)+60000}
            fence = graph / watchdog.MAINTENANCE_FENCE

            def bake():
                watchdog.atomic_json(graph / ".traffic-request.json", request)
                watchdog.rebuild(graph, request, graph / "state")
                request["expectedGeneration"] = watchdog.tile_generation(tiles)
                self.assertEqual(watchdog.current_generation(graph), request["expectedGeneration"])
                self.assertEqual((graph / "valhalla_tiles.tar").read_bytes(), fixture() + tile.read_bytes())
                fence.unlink()
                shutil.rmtree(graph / ".traffic-previous")
                request["operationId"] = hashlib.sha256(request["operationId"].encode()).hexdigest()

            def tool(argv, **kwargs):
                paths = watchdog.read_json(pathlib.Path(argv[2]))["mjolnir"]
                work = pathlib.Path(paths["tile_dir"])
                target = work / "0/003/196.gph"
                if argv[0] == "valhalla_add_predicted_traffic":
                    self.assertEqual(target.read_bytes(), b"level zero")
                    target.write_bytes(data.read_bytes())
                elif argv[0] == "valhalla_build_extract":
                    pathlib.Path(paths["traffic_extract"]).write_bytes(fixture())
                    pathlib.Path(paths["tile_extract"]).write_bytes(fixture() + target.read_bytes())
                else:
                    (work / "way_edges.txt").write_text("1,2\\n")

            with patch.object(subprocess, "run", tool), patch.object(shutil, "which", return_value=None):
                with self.assertRaisesRegex(ValueError, "clean"):
                    bake()
                self.assertFalse(fence.exists())
                watchdog.retain_clean_tiles(graph, graph)
                # Only a legacy operation admitted before the upgrade may
                # finish a nonempty replacement under its existing fence.
                watchdog.atomic_json(fence, request)
                with patch.object(watchdog, "hand_back", wraps=watchdog.hand_back) as handed:
                    bake()
                self.assertIn(watchdog.STREET_COVERAGE, [c.args[1].name for c in handed.call_args_list])
                self.assertIsNotNone(watchdog.confirm_street_archive(graph, watchdog.street_identity(graph)))
                self.assertEqual(tile.read_bytes(), b"A")
                receipt = graph / watchdog.CLEAN_RECEIPT
                watchdog.atomic_json(receipt, {"digest": "9"*64})
                with self.assertRaisesRegex(ValueError, "different street graph"):
                    bake()
                watchdog.atomic_json(receipt, {"digest": generation})
                data.write_text("B")
                watchdog.atomic_json(fence, request)
                with patch.object(watchdog, "clear_offline", side_effect=ValueError):
                    with self.assertRaises(ValueError):
                        bake()
                self.assertFalse(fence.exists())
                self.assertEqual(tile.read_bytes(), b"A")
                self.assertEqual((graph / "valhalla_tiles.tar").read_bytes(), fixture() + b"A")
                # Interrupted during publication after swapping only the tiles.
                previous = graph / ".traffic-previous"
                tiles.rename(previous / tiles.name)
                graph_tiles(graph)
                watchdog.atomic_json(fence, request)
                bake()
                self.assertEqual(tile.read_bytes(), b"B")
                data.unlink()
                with self.assertRaisesRegex(ValueError, "prepared"):
                    bake()
                (csv / ".empty").touch()
                bake()
                self.assertEqual(tile.read_bytes(), b"level zero")
                self.assertEqual(watchdog.current_generation(graph), generation)
                (graph / watchdog.CLEAN_TILES / "0/003/196.gph").write_bytes(b"changed")
                with self.assertRaisesRegex(ValueError, "clean"):
                    bake()
                self.assertFalse(fence.exists())

    def test_proxy_proves_a_trace_of_a_route_shape_like_the_route(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                evidence = fixture.write_evidence()
                request_id = str(uuid.uuid4())
                request = {
                    "openmapx_request_id": request_id,
                    "encoded_polyline": "_p~iF~ps|U",
                    "shape_match": "edge_walk",
                    "costing": "motorcycle",
                    "date_time": {"type": 0},
                    "costing_options": {"motorcycle": {"speed_types": ["current"]}},
                }
                status, _, body = fixture.request(
                    "POST",
                    "/trace_attributes",
                    json.dumps(request),
                    {"content-type": "application/json"},
                )
                self.assertEqual(status, 200)
                forwarded = json.loads(fixture.backend.requests[0][3])
                self.assertNotIn("openmapx_request_id", forwarded)
                proof = json.loads(body)["openmapx_traffic_proof"]
                self.assertEqual(proof["endpoint"], "trace_attributes")
                self.assertEqual(proof["costing"], "motorcycle")
                self.assertEqual(proof["requestId"], request_id)
                self.assertEqual(proof["writeId"], evidence["writeId"])
            finally:
                fixture.close()

    def test_partial_speeds_do_not_prove_complete_coverage(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = HttpFixture(root)
            try:
                partial = 190085882848
                fixture.write_evidence(partialEdgeIds=[partial], identities=[{}])
                request = json.dumps({
                    "openmapx_request_id": str(uuid.uuid4()),
                    "encoded_polyline": "_p~iF~ps|U",
                    "shape_match": "edge_walk",
                    "costing": "auto",
                    "date_time": {"type": 0},
                    "costing_options": {"auto": {"speed_types": ["current"]}},
                })
                def trace(ids):
                    edges = [{"id": i, "speeds_non_faded": {"current_flow": 80}} for i in ids]
                    fixture.backend.response_body = json.dumps({
                        "edges": edges, "openmapx_traffic_proof": {"forged": True}
                    }).encode()
                    status, _, body = fixture.request(
                        "POST", "/trace_attributes", request, {"content-type": "application/json"}
                    )
                    self.assertEqual(status, 200)
                    result = json.loads(body)
                    self.assertEqual(result["edges"], edges)
                    self.assertNotIn("partialEdgeIds", result)
                    return result.get("openmapx_traffic_proof")

                self.assertIsNone(trace([42, partial]))
                self.assertIsNone(trace([None]))
                self.assertIsNone(trace([str(partial)]))
                self.assertIsNone(trace([]))
                self.assertEqual(trace([42])["endpoint"], "trace_attributes")
                fixture.write_evidence(partialEdgeIds=["bad"])
                self.assertIsNone(trace([42]))
                fixture.write_evidence()
                self.assertEqual(trace([partial])["endpoint"], "trace_attributes")
            finally:
                fixture.close()

    def test_only_exact_route_paths_can_receive_proof(self):
        body = json.dumps(
            {
                "openmapx_request_id": str(uuid.uuid4()),
                "costing": "auto",
                "date_time": {"type": 0},
                "costing_options": {"auto": {"speed_types": ["current"]}},
            }
        ).encode()
        for path in ("//route", "///route", "/route/", "/trace_attributes/", "/trace_route"):
            _, eligibility = watchdog.eligible_request(path, body)
            self.assertIsNone(eligibility, path)


if __name__ == "__main__":
    unittest.main()
