"""Offline release checks. No language downloads, release builds or network."""

import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from release import ROOT, archive, sha, unpack


class ReleaseTests(unittest.TestCase):
    def test_bad_input_leaves_existing_installation_intact(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            shutil.copyfile(ROOT / "setup.ts", root / "setup.ts")
            shutil.copytree(ROOT / "notices", root / "notices")
            sentinel = root / "data/en/index.dic"
            sentinel.parent.mkdir(parents=True)
            sentinel.write_text("unchanged")
            source = root / "inputs/dictionary-en-4.0.0.tgz"
            for damaged in (False, True):
                if damaged:
                    source.parent.mkdir()
                    source.write_bytes(b"damaged")
                result = subprocess.run(
                    ["bun", "setup.ts", "--offline"],
                    check=False,
                    cwd=root,
                    text=True,
                    capture_output=True,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(
                    "Checksum mismatch" if damaged else "Missing or corrupt input",
                    result.stderr,
                )
                self.assertEqual(sentinel.read_text(), "unchanged")
                self.assertFalse(list((root / "target").glob("packs-*")))

    def test_archive_has_stable_contents_and_portable_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data = root / "data"
            data.mkdir()
            sample = data / "données"
            sample.write_bytes(b"version 1")
            archive(data, root / "one.gz")
            sample.chmod(0o600)
            archive(data, root / "two.gz")
            self.assertEqual(sha(root / "one.gz"), sha(root / "two.gz"))
            unpack(root / "two.gz", root / "out")
            self.assertEqual(
                (root / "out/data/données").read_bytes(), sample.read_bytes()
            )
