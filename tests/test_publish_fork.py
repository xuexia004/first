"""Exercise the optional publisher against a disposable local remote only."""
from argparse import Namespace
import contextlib
import hashlib
import io
import os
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

    @patch.dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file")
    def test_publish_only_reviewed_patch_to_new_branch(self):
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(io.StringIO()):
            root = Path(folder)
            upstream, remote = root / "upstream", root / "remote"

            def git(repo, *args):
                return subprocess.check_output(["git", *args], cwd=repo)

            git(root, "init", "--quiet", "--bare", str(remote))
            git(root, "init", "--quiet", str(upstream))
            (upstream / "value.txt").write_bytes(b"one\nline\n")
            git(upstream, "add", "value.txt")
            git(upstream, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                "commit", "-qm", "before")
            base = git(upstream, "rev-parse", "HEAD").decode().strip()
            path = root / "change.patch"
            path.write_bytes(b"--- a/value.txt\n+++ b/value.txt\n@@ -1,2 +1,2 @@\n-one\n+two\n line\n")
            git(upstream, "apply", "--cached", str(path))
            expected_tree = git(upstream, "write-tree")

            for autocrlf, eol in (("true", b"\r\n"), ("false", b"\n")):
                with self.subTest(autocrlf=autocrlf), patch.object(
                    publisher, "destination", return_value=(str(remote), "ada@example.invalid")
                ) as dest:
                    source = root / autocrlf
                    git(root, "clone", "-q", "-c", f"core.autocrlf={autocrlf}", str(upstream), str(source))
                    value = source / "value.txt"
                    self.assertEqual(value.read_bytes(), b"one" + eol + b"line" + eol)
                    args = Namespace(repo=source, upstream="demo/tool", fork="ada", branch=f"fix/{autocrlf}",
                                     patch=path, sha256="invalid", base=base, message="Change value", confirm=True)
                    with self.assertRaisesRegex(ValueError, "digest"):
                        publisher.publish(args)
                    args.sha256 = hashlib.sha256(path.read_bytes()).hexdigest()
                    dest.assert_not_called()

                    # Invalidate Git's stat cache so status must compare the checked-out bytes.
                    stat = value.stat()
                    os.utime(value, ns=(stat.st_atime_ns, stat.st_mtime_ns - 2_000_000_000))
                    self.assertEqual(git(source, "--no-optional-locks", "status", "--porcelain"), b"")
                    publisher.publish(args)
                    self.assertEqual(git(remote, "rev-parse", args.branch + "^{tree}"), expected_tree)
                    self.assertEqual(git(remote, "rev-parse", args.branch + "^").decode().strip(), base)
                    self.assertEqual(value.read_bytes(), b"two" + eol + b"line" + eol)
                    git(source, "switch", "-q", "--detach", base)
                    with self.assertRaisesRegex(ValueError, "already exists"):
                        publisher.publish(args)

                    dest.reset_mock()
                    args.base = "0" * len(base)
                    with self.assertRaisesRegex(ValueError, "baseline"):
                        publisher.publish(args)
                    args.base = base
                    value.write_bytes(b"local edit" + eol)
                    with self.assertRaisesRegex(ValueError, "clean project root"):
                        publisher.publish(args)
                    git(source, "add", "value.txt")
                    with self.assertRaisesRegex(ValueError, "clean project root"):
                        publisher.publish(args)
                    dest.assert_not_called()
