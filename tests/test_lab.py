"""Exercise real text patches and Git, with no dependency on a Docker daemon."""

import hashlib
import io
from pathlib import Path
import subprocess
import tempfile
import sys
import unittest
from unittest.mock import patch

import contriblens_cli as cli
from lab import run_lab


def check(path, original, edited, **options):
    return run_lab(dict(action="check", path=path, original=original, edited=edited, **options))


class LabTests(unittest.TestCase):
    def test_timeout_requires_distinct_scopes_default_and_override(self):
        doc = run_lab({"action": "example", "number": 218, "title": "Document client timeout defaults"})
        before, after = doc["original"], doc["suggested"]
        baseline = check(doc["path"], before, before, example=218)
        self.assertEqual(baseline["patch"], "")
        self.assertFalse(baseline["baseline"]["passed"])
        self.assertEqual(baseline["baseline"], baseline["result"])
        for partial in [
            after.replace("30 seconds", "15 seconds"), after.replace("timeout=60", "timeout=30"),
            after.replace("session read timeout limits", "timeout limits"),
            after.replace("HTTP connection timeout", "timeout"),
            after.replace("timeout=60", "timeout=45"),
        ]:
            self.assertFalse(check(doc["path"], before, partial, example=218)["result"]["passed"])
        full = check(doc["path"], before, after, example=218)
        self.assertTrue(full["result"]["passed"])
        self.assertTrue(all(c["passed"] for c in full["checks"]))

    def test_other_examples_only_check_the_case_document(self):
        doc = run_lab({"action": "example", "number": 164, "title": "Structured output"})
        self.assertIn("Structured output", doc["suggested"])
        report = check(doc["path"], doc["original"], doc["suggested"], example=164)
        self.assertFalse(report["baseline"]["passed"])
        self.assertTrue(report["result"]["passed"])
        self.assertIn("示例文档", report["result"]["output"])

    def test_static_checks_do_not_run_user_code_or_claim_a_test_run(self):
        with tempfile.TemporaryDirectory() as folder:
            marker = Path(folder, "unexpected")
            text = f"from pathlib import Path\nPath({str(marker)!r}).touch()\n"
            report = check("src/task.py", "", text, command="ignored")
            self.assertTrue(all(c["passed"] for c in report["checks"]))
            self.assertNotIn("baseline", report)
            self.assertNotIn("result", report)
            self.assertFalse(marker.exists())

    def test_invalid_syntax_and_risk_findings(self):
        for path, text, name in [
            ("x.py", "def broken(:", "Python 语法"),
            ("x.json", '{"value":NaN}', "JSON 语法"),
            ("x.toml", "name = ", "TOML 语法"),
            ("x.txt", "<<<<<<< HEAD\n", "冲突标记"),
            ("x.txt", 'api_key = "examplevalue"', "敏感信息"),
        ]:
            with self.subTest(path=path, name=name):
                items = check(path, "", text)["checks"]
                self.assertIn(name, [item["name"] for item in items if not item["passed"]])

    def test_equals_underlines_in_existing_and_new_headings_are_not_conflicts(self):
        for path in ("README.md", "README.rst"):
            heading = "Changes\n=======\n\n"
            for before in (heading + "old text\n", "old text\n"):
                with self.subTest(path=path, before=before):
                    report = check(path, before, heading + "new text\n")
                    self.assertTrue(all(c["passed"] for c in report["checks"]))
                    self.assertEqual(report["added"], 1 if before.startswith(heading) else 4)
                    self.assertEqual(report["removed"], 1)

    def test_conflicts_still_block_review_even_outside_the_edit(self):
        for conflict in (
            "<<<<<<< HEAD\nours\n",
            "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other\n",
            "<<<<<<< HEAD\nours\n||||||| base\nold\n=======\ntheirs\n>>>>>>> other\n",
            ">>>>>>> other",
        ):
            with self.subTest(conflict=conflict):
                report = check("README.md", "before\n" + conflict, "after\n" + conflict)
                self.assertEqual([c["name"] for c in report["checks"] if not c["passed"]], ["冲突标记"])

    def test_python_syntax_accepts_one_leading_bom_and_preserves_patch_bytes(self):
        for name in ("client.py", "client.pyi"):
            for prefix in ("", "\ufeff"):
                with self.subTest(name=name, prefix=prefix), tempfile.TemporaryDirectory() as folder:
                    before = prefix + 'name = "old"\n'
                    after = before.replace("old", "new")
                    report = check(name, before, after)
                    self.assertTrue(all(c["passed"] for c in report["checks"]))
                    path = Path(folder, name)
                    path.write_bytes(before.encode())
                    subprocess.run(["git", "-c", "core.autocrlf=false", "apply", "-"],
                                   input=report["patch"].encode(), cwd=folder, check=True)
                    self.assertEqual(path.read_bytes(), after.encode())
                    compile(path.read_bytes(), name, "exec")
            for bad in ("\ufeffdef broken(:", "x = \ufeff1", "\ufeff\ufeffx = 1"):
                with self.subTest(name=name, bad=bad):
                    report = check(name, "", bad)
                    self.assertEqual([c["name"] for c in report["checks"] if not c["passed"]], ["Python 语法"])

    def test_rejects_unsafe_paths_and_invalid_requests(self):
        for path in ["/etc/file", "../foo", ".git/config", "x/.GIT/HEAD", "a//b", "x\tfoo",
                     "x\n+++ b/other", "a\\b", "C:foo", ".", None]:
            with self.subTest(path=path), self.assertRaises(ValueError):
                check(path, "", "ok")
        for request in [{"action": "run"}, {"action": "example", "number": True, "title": "X"}, []]:
            with self.assertRaises(ValueError):
                run_lab(request)
        for value in [False, "\x00", "x" * 256_001]:
            with self.assertRaises(ValueError):
                check("abc.py", value, "1")

    def test_git_apply_roundtrips_patch_bytes_and_counts_changed_lines(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder, "示例 file.txt")
            for before, after in [
                ("a\r\nb\r\n", "a\r\n--- b\r\n"),
                ("abc\nend", "abc\nend\n"),
                ("one\u2028two", "one\u2028three"),
                ("first\n+++ test\nlast", "first\nnew\nlast"),
            ]:
                with self.subTest(before=before):
                    report = check(path.name, before, after)
                    self.assertEqual((report["added"], report["removed"]), (1, 1))
                    path.write_bytes(before.encode())
                    subprocess.run(["git", "-c", "core.autocrlf=false", "apply", "-"], input=report["patch"].encode(), cwd=folder, check=True)
                    self.assertEqual(path.read_bytes(), after.encode())


class CliTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.repo = Path(folder.name)
        cli._git(self.repo, "init", "-q", "--template=")
        self.source = self.repo / "calc.py"
        self.source.write_text("x = 1\n", newline="\n")
        (self.repo / ".env").write_text("SAMPLE=true")
        cli._git(self.repo, "add", ".")
        cli._git(self.repo, "-c", "user.name=Demo", "-c", "user.email=test@example.invalid",
                 "commit", "-qm", "fixture")
        self.source.write_text("uncommitted work")
        (self.repo / "local.txt").touch()
        self.diff = check("calc.py", "x = 1\n", "x = 2\n")["patch"].encode()

    def commit_files(self, files):
        for name, data in files.items():
            target = self.repo / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        cli._git(self.repo, "add", "--", *files)
        cli._git(self.repo, "-c", "user.name=Demo", "-c", "user.email=test@example.invalid",
                 "commit", "-qm", "more files")
        return cli._git(self.repo, "rev-parse", "HEAD").decode().strip()

    def test_check_and_apply_on_head_without_touching_user_files(self):
        snapshots = []

        def fake_run(directory, image, command):
            self.assertEqual([item.name for item in directory.iterdir()], ["calc.py"])
            snapshots.append((directory / "calc.py").read_text())
            return {"passed": len(snapshots) == 2, "exitCode": 2 - len(snapshots), "output": ""}

        with patch.object(cli, "_run_container", side_effect=fake_run):
            record = cli.verify(self.repo, self.diff, "test-image", ["python", "-m", "unittest"])
        self.assertEqual(snapshots, ["x = 1\n", "x = 2\n"])
        self.assertFalse(record["baseline"]["passed"])
        self.assertTrue(record["result"]["passed"])
        self.assertEqual(record["patchSha256"], hashlib.sha256(self.diff).hexdigest())
        self.assertEqual(self.source.read_text(), "uncommitted work")

    def test_local_zero_exit_requires_assertions_and_fresh_outputs(self):
        script = ("from calc import x; from pathlib import Path; "
                  "assert not Path('result').exists(); print(x); "
                  "x == 2 and Path('result').write_text('ok')")
        record = cli.verify(self.repo, self.diff, None, [sys.executable, "-c", script],
                            local=True, expected="2", artifact="result")
        self.assertEqual(record["version"], 2)
        self.assertEqual(record["baseline"]["exitCode"], 0)
        self.assertFalse(record["baseline"]["passed"])
        self.assertTrue(record["result"]["passed"])
        self.assertFalse((self.repo / "result").exists())
        self.assertEqual(self.source.read_text(), "uncommitted work")
        for extra in ({}, {"artifact": "../outside"}, {"artifact": "calc.py"}):
            with self.assertRaises(ValueError):
                cli.verify(self.repo, self.diff, None, [sys.executable, "-V"], local=True, **extra)

    def test_unittest_skips_do_not_count_as_execution(self):
        suite = b"""import unittest
from calc import x
class TestCalc(unittest.TestCase):
    @unittest.skip('unsupported here')
    def test_unused(self):
        self.fail()
"""
        for case, extra, passed, code in [
            ("single", b"", False, 0),
            ("multiple", b"    test_another = test_unused\n", False, 0),
            ("partial", b"    def test_active(self): self.assertEqual(x, 2)\n", True, 0),
            ("failed", b"    def test_active(self): self.assertEqual(x, 3)\n", False, 1),
        ]:
            with self.subTest(case=case):
                self.commit_files({"tests/test_calc.py": suite + extra})
                record = cli.verify(self.repo, self.diff, None,
                                    [sys.executable, "-m", "unittest", "discover", "-s", "tests"],
                                    local=True, expected="OK")
                self.assertFalse(record["baseline"]["passed"])
                result = record["result"]
                self.assertEqual(result["exitCode"], code)
                self.assertIn("skipped=", result["output"])
                self.assertEqual(result["passed"], passed)
                if not code:
                    self.assertTrue(result["assertions"][0]["passed"])
        self.commit_files({"tests/test_calc.py": b""})
        empty = cli.verify(self.repo, self.diff, None, [sys.executable, "-m", "unittest", "discover", "-s", "tests"],
                           local=True, expected="Ran 0 tests")
        self.assertFalse(empty["result"]["passed"])

    def test_mismatched_patch_never_starts_a_container(self):
        with patch.object(cli, "_run_container") as run:
            with self.assertRaises(subprocess.CalledProcessError):
                cli.verify(self.repo, self.diff.replace(b"x = 1", b"x = 3"), "test-image", ["test"])
            run.assert_not_called()

    def test_multiple_files_share_one_head_and_one_pair_of_runs(self):
        name = "tests/多行 测试.txt"
        # File-header lookalikes inside a hunk, CRLF, two hunks, no final LF.
        body = "".join(f"same {n}\r\n" for n in range(12))
        original, edited = "-- a/foo\r\n" + body + "before", "++ b/bar\r\n" + body + "after"
        commit = self.commit_files({name: original.encode()})
        diff = self.diff + check(name, original, edited)["patch"].encode()
        snapshots = []

        def fake_run(directory, image, command):
            snapshots.append(((directory / "calc.py").read_bytes(), (directory / name).read_bytes()))
            return {"passed": len(snapshots) == 2, "exitCode": 2 - len(snapshots), "output": ""}

        with patch.object(cli, "_run_container", side_effect=fake_run):
            record = cli.verify(self.repo, diff, "image", ["test"])
        self.assertEqual(snapshots, [(b"x = 1\n", original.encode()), (b"x = 2\n", edited.encode())])
        self.assertEqual(record["commit"], commit)
        self.assertEqual(record["version"], 1)
        self.assertEqual(record["patchSha256"], hashlib.sha256(diff).hexdigest())
        self.assertEqual(self.source.read_text(), "uncommitted work")
        self.assertEqual((self.repo / name).read_bytes(), original.encode())

    def test_eight_files_limit_and_no_duplicate_or_oversized_patch(self):
        files = {f"test{i}.txt": b"old\n" for i in range(8)}
        self.commit_files(files)
        diff = b"".join(check(name, "old\n", "new\n")["patch"].encode() for name in files)
        with patch.object(cli, "_run_container", return_value={"passed": True}) as run:
            cli.verify(self.repo, diff, "image", ["test"])
            self.assertEqual(run.call_count, 2)
            run.reset_mock()
            for invalid in (self.diff + diff, self.diff + self.diff, self.diff + b"x" * (1024 * 1024)):
                with self.assertRaises(ValueError):
                    cli.verify(self.repo, invalid, "image", ["test"])
            run.assert_not_called()

    def test_unsafe_or_unsupported_second_target_blocks_both_runs(self):
        self.commit_files({"safe.txt": b"value\n", "binary.bin": b"value\n\0example\n"})
        second = check("safe.txt", "value\n", "changed\n")["patch"].encode()
        with patch.object(cli, "_run_container") as run:
            for tail in [
                *(second.replace(b"safe.txt", path) for path in (
                    b"../outside", b".git/config", b".env", b"/absolute", b"dir\\name",
                    b"missing.txt", b"binary.bin", b"local.txt",
                )),
                second.replace(b"a/safe.txt", b"/dev/null"),
                second.replace(b"b/safe.txt", b"/dev/null"),
                second.replace(b"b/safe.txt", b"b/calc.py"),
                second.replace(b"changed", b"\0"),
                second.replace(b"changed", b"\xff"),
                b"diff --git a/safe.txt b/safe.txt\nold mode 100644\nnew mode 100755\n",
                b"GIT binary patch\n",
            ]:
                with self.subTest(tail=tail), self.assertRaises(ValueError):
                    cli.verify(self.repo, self.diff + tail, "image", ["test"])
            with self.assertRaises(subprocess.CalledProcessError):
                cli.verify(self.repo, self.diff + second.replace(b"value", b"wrong"), "image", ["test"])
            run.assert_not_called()

    def test_symbolic_link_in_second_target_never_reaches_test_environment(self):
        link = self.repo / "alias.py"
        try:
            link.symlink_to("calc.py")
        except OSError:
            self.skipTest("host cannot create a symlink")
        cli._git(self.repo, "add", "alias.py")
        cli._git(self.repo, "-c", "user.name=Demo", "-c", "user.email=test@example.invalid",
                 "commit", "-qm", "fixture symlink")
        with patch.object(cli, "_run_container") as run:
            with self.assertRaises(ValueError):
                cli.verify(self.repo, self.diff + self.diff.replace(b"calc.py", b"alias.py"), "image", ["test"])
            run.assert_not_called()

    def test_docker_flags_and_zero_test_detection(self):
        with tempfile.TemporaryDirectory() as folder, patch("subprocess.Popen") as popen:
            proc = popen.return_value.__enter__.return_value
            proc.wait.return_value = 0
            proc.stdout = io.BytesIO(b"Ran 0 tests in 0.01s\nOK")
            result = cli._run_container(Path(folder), "test-image", ["python", "-m", "unittest"])
            self.assertFalse(result["passed"])
            args = popen.call_args.args[0]
            for flag in ["--network=none", "--cap-drop=ALL", "--read-only", "--pull=never", "--user=65534:65534"]:
                self.assertIn(flag, args)
            self.assertNotIn(folder, str(args))
            self.assertEqual(args[-3:], ["python", "-m", "unittest"])
            for ran, skipped in [(1, 1), (3, 3), (3, 2)]:
                log = f"Ran {ran} {'test' if ran == 1 else 'tests'} in 0.01s\r\n\r\nOK (skipped={skipped})\r\n"
                proc.stdout = io.BytesIO(log.encode())
                result = cli._run_container(Path(folder), "test-image", ["python", "-m", "unittest"])
                self.assertEqual(result["output"], log)
                self.assertEqual(result["passed"], ran != skipped)

    def test_docker_failure_never_falls_back_to_the_host(self):
        with tempfile.TemporaryDirectory() as folder, patch("subprocess.Popen", side_effect=FileNotFoundError) as spawn:
            with self.assertRaises(FileNotFoundError):
                cli._run_container(Path(folder), "test-image", ["untrusted-command"])
            self.assertEqual(spawn.call_count, 1)
            self.assertEqual(spawn.call_args.args[0][:2], ["docker", "run"])

    def test_timeout_removes_only_the_named_container(self):
        with tempfile.TemporaryDirectory() as folder, patch("subprocess.Popen") as popen, patch("subprocess.run") as run:
            proc = popen.return_value.__enter__.return_value
            proc.stdout = io.BytesIO()
            proc.wait.side_effect = subprocess.TimeoutExpired("docker", 120)
            with self.assertRaises(subprocess.TimeoutExpired):
                cli._run_container(Path(folder), "test-image", ["test"])
            args = popen.call_args.args[0]
            self.assertEqual(run.call_args.args[0], ["docker", "rm", "-f", args[args.index("--name") + 1]])
