"""Inspect a bounded mobile ZIP before passing it to platform tools."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import unicodedata
import zipfile

MAX_BYTES = 2 * 1024**3
MARKERS = ["EXUpdatesURL", "expo-updates", "localhost:3000", "127.0.0.1:3000", "eas.json", "expo.dev/--/api"]
ENCODED = [s.encode(enc) for s in MARKERS for enc in ("utf-8", "utf-16-le")]
OVERLAP = max(map(len, ENCODED)) - 1


def check(ok, reason="invalid archive structure"):
    if not ok:
        raise ValueError(reason)


def inspect(path, kind, temp):
    check(0 < os.path.getsize(path) <= MAX_BYTES)
    with zipfile.ZipFile(path) as archive:
        entries = archive.infolist()
        check(0 < len(entries) <= 65536)
        seen = set()
        total = 0
        for item in entries:
            name = item.orig_filename
            key = unicodedata.normalize("NFC", name.rstrip("/"))
            # AAPT2 can shorten res/ names to both 2F.xml and 2f.xml. Android
            # reads those entries case-sensitively without filesystem extraction.
            # Keep rejecting ambiguous identities, assets and extracted IPA paths.
            compiled = kind == "apk" and re.fullmatch(r"res/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]+)*", key)
            if not compiled:
                key = key.casefold()
            check(name == item.filename and key not in seen and len(name) <= 1024)
            check(not re.search(r'[\x00-\x1f\\:]', name))
            check(not any(p in ("", ".", "..") for p in name.rstrip("/").split("/")))
            check(stat.S_IFMT(item.external_attr >> 16) in (0, stat.S_IFREG, stat.S_IFDIR))
            check(item.flag_bits & 1 == 0 and item.compress_type in (0, 8))
            check(".dSYM/" not in name and not any(s in name for s in ["EXUpdates", *MARKERS]),
                  "forbidden archive entry")
            total += item.file_size
            check(total <= MAX_BYTES)
            seen.add(key)

        names = set(archive.namelist())
        if kind == "ipa":
            roots = [n for n in names if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", n)]
            check(len(roots) == 1, "expected one iOS application")
            prefix = roots[0].removesuffix("Info.plist")
            check(prefix + "_CodeSignature/CodeResources" in names, "missing application signature")
            check(archive.getinfo(roots[0]).file_size <= 1024**2)
        else:
            prefix = "base/assets/" if kind == "aab" else "assets/"
            manifest = "base/manifest/AndroidManifest.xml" if kind == "aab" else "AndroidManifest.xml"
            dex = "base/dex/classes.dex" if kind == "aab" else "classes.dex"
            check(manifest in names and dex in names, "missing Android manifest or classes")
            check(archive.getinfo(manifest).file_size <= 16 * 1024**2)
            if kind == "aab":
                check("BundleConfig.pb" in names)
            with archive.open(dex) as stream:
                check(stream.read(4) == b"dex\n")

        resource = prefix + "openmapx-build.json"
        notices = prefix + "openmapx-notices.json"
        check(resource in names and notices in names, "missing identity or notices")
        check(archive.getinfo(resource).file_size <= 4096)
        check(0 < archive.getinfo(notices).file_size <= 16 * 1024**2)
        signed = any(re.fullmatch(r"META-INF/[^/]+\.(RSA|DSA|EC|SF)", n, re.I) for n in names)
        if kind == "apk":
            with open(path, "rb") as source:
                source.seek(archive.start_dir - 16)
                signed |= source.read(16) == b"APK Sig Block 42"

        # Only an IPA requires extraction. Validate every name and type first.
        for item in entries:
            if item.is_dir():
                continue
            target = None
            if kind == "ipa" and item.filename.startswith(prefix):
                dest = Path(temp, item.filename)
                dest.parent.mkdir(parents=True, exist_ok=True)
                target = dest.open("xb")
            try:
                with archive.open(item) as stream:
                    tail = b""
                    while chunk := stream.read(1024 * 256):
                        joined = tail + chunk
                        check(not any(s in joined for s in ENCODED), "forbidden release marker")
                        tail = joined[-OVERLAP:]
                        if target:
                            target.write(chunk)
            finally:
                if target:
                    target.close()
                    if item.external_attr >> 16 & 0o111:
                        dest.chmod(0o700)

        return {"prefix": prefix, "signed": signed, "resource": json.loads(archive.read(resource)),
                "noticesSha256": hashlib.sha256(archive.read(notices)).hexdigest()}


if __name__ == "__main__":
    try:
        print(json.dumps(inspect(*sys.argv[1:])))
    except ValueError as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("invalid archive structure")
