"""Exercise the optional publisher against a disposable local remote only."""
from argparse import Namespace
import contextlib
import hashlib
import io
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import contriblens_push as publisher


class PublishTests(unittest.TestCase):
    def test_upstream_and_invalid_branch_never_contact_github(self):
        with patch.object(publisher, "urlopen") as fetch:
            for owner, branch in (("DEMO", "fix"), ("ada", "../main"), ("ada", "-f")):
                with self.assertRaises(ValueError):
                    publisher.destination("demo/tool", owner, branch)
            fetch.assert_not_called()

    def test_publish_only_reviewed_patch_to_new_branch(self):
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(io.StringIO()):
            root = Path(folder)
            source, remote = root / "checkout", root / "remote"

            def git(*args):
                return subprocess.check_output(["git", "-c", "core.autocrlf=false", *args], cwd=root).strip()

            git("init", "--quiet", "--bare", str(remote))
            git("init", "--quiet", str(source))
            (source / "value.txt").write_bytes(b"one\n")
            git("-C", str(source), "add", "value.txt")
            git("-C", str(source), "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                "commit", "-qm", "before")
            base = git("-C", str(source), "rev-parse", "HEAD").decode()
            path = root / "change.patch"
            path.write_bytes(b"--- a/value.txt\n+++ b/value.txt\n@@ -1 +1 @@\n-one\n+two\n")
            args = Namespace(repo=source, upstream="demo/tool", fork="ada", branch="fix/value",
                             patch=path, sha256="invalid", base=base, message="Change value", confirm=True)
            with patch.object(publisher, "destination", return_value=(str(remote), "ada@example.invalid")) as dest:
                with self.assertRaisesRegex(ValueError, "digest"):
                    publisher.publish(args)
                dest.assert_not_called()
                args.sha256 = hashlib.sha256(path.read_bytes()).hexdigest()
                publisher.publish(args)
                self.assertEqual(git("-C", str(remote), "show", "fix/value:value.txt"), b"two")
                self.assertEqual(git("-C", str(remote), "rev-parse", "fix/value^").decode(), base)
                git("-C", str(source), "switch", "-q", "--detach", base)
                with self.assertRaisesRegex(ValueError, "already exists"):
                    publisher.publish(args)
