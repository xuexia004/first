"""Local Git round trips. Never invoke Codex, GitHub, or a project-supplied command."""

import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

import contriblens_codex as runner
import contriblens_cli as cli


REPORT = {
    "summary": "修复无换行文本并补充回归测试。",
    "verification": "Targeted tests passed. Full suite was not run.",
    "tests": [{"command": "python -m unittest", "status": "passed", "detail": "2 tests passed."}],
    "risks": ["未执行完整测试。"],
}


@unittest.skipUnless(shutil.which("git"), "requires Git")
class RunnerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.repo = self.home / "test checkout"
        self.repo.mkdir()
        self.git("init", "-q", "--template=")
        self.git("remote", "add", "origin", "https://github.com/org/project.git")
        self.code = self.repo / "code.py"
        self.code.write_bytes(b"print(0)")
        (self.repo / "stale.txt").write_bytes(b"stale\n")
        (self.repo / ".gitignore").write_bytes(b"ignored\n")
        self.git("add", ".")
        self.git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base")
        self.task = {"schema": "contriblens.codex.task.v1", "id": "0" * 32, "repo": "org/project",
                     "baseBranch": "main", "baseSha": self.git("rev-parse", "HEAD").decode().strip(),
                     "issue": 123, "title": "Regression", "prompt": "上游提供的问题描述"}
        self.source = self.home / "task.json"
        self.source.write_text(json.dumps(self.task), encoding="utf-8")
        self.out = self.home / ".contriblens" / "codex" / self.task["id"] / "result.json"
        self.enterContext(patch.object(Path, "home", return_value=self.home))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))

    def git(self, *params):
        return runner._git(self.repo, *params)

    def run_task(self, *args):
        runner.main([str(self.source), "--repo", str(self.repo), *args])
        return json.loads(self.out.read_text(encoding="utf-8"))

    def test_web_handoff_collect_and_independent_verify(self):
        self.git("config", "core.autocrlf", "false")
        source = ("--- a/code.py\n+++ b/code.py\n@@ -1 +1 @@\n-print(0)\n"
                  "\\ No newline at end of file\n+print(1)\n")
        task = dict(self.task, initialPatch=source, initialSha256=hashlib.sha256(source.encode()).hexdigest())
        with self.assertRaises(ValueError):
            runner.validate_task(dict(task, initialSha256="0" * 64))
        runner.apply_initial(self.repo, runner.validate_task(task))
        self.assertEqual(self.code.read_bytes(), b"print(1)\n")
        (self.repo / "stale.txt").unlink()
        tests = self.repo / "tests"
        tests.mkdir()
        (tests / "test.py").write_bytes(b"tested\n")
        details = dict(REPORT, tests=[dict(REPORT["tests"][0], stage="regression")])
        result = json.loads(runner.result_bytes(self.repo, task, details, "codex"))
        self.assertEqual(result["tests"][0]["stage"], "regression")
        self.assertCountEqual(result["paths"], ["code.py", "stale.txt", "tests/test.py"])
        steps = []
        cmd = [sys.executable, "-c",
               "from pathlib import Path; assert not Path('stale.txt').exists();"
               "assert Path('tests/test.py').read_bytes()==b'tested'+bytes([10]);"
               "exec(Path('code.py').read_text())"]
        record = cli.verify(self.repo, result["patch"].encode(), None, cmd,
                            local=True, expected="1", progress=steps.append)
        self.assertEqual(steps, ["baseline", "regression"])
        self.assertFalse(record["baseline"]["passed"])
        self.assertTrue(record["result"]["passed"], record)
        self.assertEqual(record["patchSha256"], result["patchSha256"])
        self.assertEqual(record["commit"], task["baseSha"])

    def test_git_patch_rejects_ambiguous_operations_and_empty_node_runs(self):
        valid = b"diff --git a/a b/a\nnew file mode 100644\n--- /dev/null\n+++ b/a\n@@ -0,0 +1 @@\n+ok\n"
        self.assertEqual(cli._patch_paths(valid), ["a"])
        for bad in (valid.replace(b"100644", b"120000"), valid.replace(b"b/a", b"b/b", 1),
                    valid.replace(b"b/a", b"b/../a"), valid + valid):
            with self.assertRaises(ValueError):
                cli._patch_paths(bad)
        self.assertTrue(cli._no_tests("# tests 0\n# pass 0\n"))
        self.assertTrue(cli._no_tests("ℹ tests 2\nℹ pass 0\nℹ skipped 2"))
        self.assertFalse(cli._no_tests("# tests 2\n# pass 1\n# skipped 1\n"))
        self.assertTrue(cli._no_tests("===== 2 skipped in 0.08s ====="))
        self.assertFalse(cli._no_tests("1 passed, 2 skipped in 0.08s"))

    def test_collect_partial_staging_add_delete_no_final_newline(self):
        self.git("config", "core.autocrlf", "false")
        self.code.write_bytes(b"print(1)")
        self.git("add", "--", "code.py")
        self.code.write_bytes(b"print(2)")
        (self.repo / "新的 文件.txt").write_bytes(b"new\r\n")
        (self.repo / "stale.txt").unlink()
        (self.repo / "ignored").write_bytes(b"ignored")
        before = self.git("diff", "--cached")
        objects = self.git("count-objects", "-v")
        copy = self.home / "manual.json"
        with patch.object(runner, "run_codex") as agent:
            data = self.run_task("--collect", "--output", str(copy))
            agent.assert_not_called()
        self.assertEqual(copy.read_bytes(), self.out.read_bytes())
        self.assertEqual(data["schema"], "contriblens.codex.result.v1")
        self.assertEqual(data["mode"], "manual")
        self.assertEqual(data["tests"], [])
        self.assertEqual(data["verification"], "")
        self.assertEqual(data["paths"], ["code.py", "stale.txt", "新的 文件.txt"])
        self.assertIn("+print(2)", data["patch"])
        self.assertIn("No newline at end of file", data["patch"])
        self.assertIn("+++ /dev/null", data["patch"])
        self.assertIn("--- /dev/null", data["patch"])
        self.assertIn("+new\r\n", data["patch"])
        self.assertEqual(hashlib.sha256(data["patch"].encode()).hexdigest(), data["patchSha256"])
        self.assertEqual(before, self.git("diff", "--cached"))
        self.assertEqual(objects, self.git("count-objects", "-v"))
        self.assertEqual(self.code.read_bytes(), b"print(2)")

    def test_collect_respects_checkout_line_endings_without_inheriting_filters(self):
        # Git for Windows defaults to this at system level, outside .git/config.
        self.enterContext(patch.dict(os.environ, HOME=str(self.home), XDG_CONFIG_HOME=str(self.home)))
        (self.home / ".gitconfig").write_text(
            '[core]\n\tautocrlf = true\n[filter "external"]\n\trequired = true\n', encoding="utf-8")
        (self.repo / ".gitattributes").write_bytes(b"*.py filter=external\nraw.txt -text\n")
        self.code.write_bytes(b"first\nold\nlast\n")
        self.git("add", ".")
        self.git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "lines")
        self.task["baseSha"] = self.git("rev-parse", "HEAD").decode().strip()
        self.source.write_text(json.dumps(self.task), encoding="utf-8")
        self.code.write_bytes(b"first\r\nnew\r\nlast\r\n")
        (self.repo / "raw.txt").write_bytes(b"verbatim\r\n")
        for setting in ("true", "input", "false"):
            with self.subTest(setting=setting):
                if setting != "true":
                    self.git("config", "core.autocrlf", setting)
                data = self.run_task("--collect")
                self.assertIn("+verbatim\r\n", data["patch"])
                if setting == "false":
                    self.assertIn("+first\r\n", data["patch"])
                else:
                    self.assertIn(" first\n-old\n+new\n last\n", data["patch"])
                self.assertEqual(self.git("diff", "--cached"), b"")
                self.assertEqual(self.code.read_bytes(), b"first\r\nnew\r\nlast\r\n")

    def test_clean_repo_executes_agent_with_pinned_identity_and_returns_failed_tests_honestly(self):
        def edit(repo, task, timeout):
            self.assertEqual(repo, self.repo)
            self.assertEqual(task, self.task)
            self.assertEqual(timeout, 90)
            self.code.write_bytes(b"print(3)")
            return {**REPORT, "verification": "Failed.", "tests": [
                {"command": "pytest", "status": "failed", "detail": "1 failure"}]}
        with patch.object(runner, "run_codex", side_effect=edit):
            data = self.run_task("--timeout", "90")
        self.assertEqual(data["mode"], "codex")
        self.assertEqual(data["tests"][0]["status"], "failed")
        for key in ("id", "repo", "issue", "baseSha"):
            self.assertEqual(data[key], self.task[key])

    def test_report_never_runs_commands_or_overrides_binding(self):
        self.code.write_bytes(b"print(4)")
        report = self.home / "report.json"
        report.write_text(json.dumps({**REPORT, "mode": "codex", "repo": "wrong/other", "patch": "fake"}))
        data = self.run_task("--collect", "--report", str(report))
        self.assertEqual(data["repo"], self.task["repo"])
        self.assertEqual(data["mode"], "manual")
        self.assertEqual(data["tests"], REPORT["tests"])
        self.assertIn("+print(4)", data["patch"])

    def test_collect_report_must_stay_outside_checkout(self):
        report = self.repo / "report.json"
        report.write_text(json.dumps(REPORT))
        with contextlib.chdir(self.repo):
            for path in ("report.json", str(report)):
                with self.subTest(path=path), self.assertRaisesRegex(ValueError, "--report"):
                    self.run_task("--collect", "--report", path)
                self.assertFalse(self.out.exists())
            self.code.write_bytes(b"print(42)")
            self.git("add", "code.py")
            staged = self.git("diff", "--cached")
            with self.assertRaisesRegex(ValueError, "--report"):
                self.run_task("--collect", "--report", "./report.json")
            self.assertEqual(self.git("diff", "--cached"), staged)
            report.rename(self.home / "report.json")
            (self.repo / "new.py").write_bytes(b"print(1)\n")
            data = self.run_task("--collect", "--report", "../report.json")
            self.assertEqual(data["tests"], REPORT["tests"])
            self.assertNotIn("report.json", data["patch"])
            self.assertIn("new.py", data["patch"])
            self.assertIn("+print(42)", data["patch"])
            self.assertEqual(self.git("diff", "--cached"), staged)

    def test_agent_disabled_for_mismatch_and_dirty_repo(self):
        with patch.object(runner, "run_codex") as agent:
            self.code.write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "工作区"):
                self.run_task()
            self.git("remote", "set-url", "origin", "https://github.com/org/project.git@other.invalid")
            with self.assertRaisesRegex(ValueError, "origin"):
                self.run_task("--collect")
            self.git("remote", "set-url", "origin", "git@github.com:org/project.git")
            self.source.write_text(json.dumps({**self.task, "baseSha": "1"*40}))
            with self.assertRaisesRegex(ValueError, "HEAD"):
                self.run_task("--collect")
            agent.assert_not_called()
        self.assertFalse(self.out.exists())

    def test_refuse_empty_binary_secret_and_oversized_patch(self):
        with self.assertRaisesRegex(ValueError, "1 至 100"):
            self.run_task("--collect")
        for content in [b"\x00oops", b"ghp_" + b"a" * 30, b"x" * (runner.MAX_PATCH + 1)]:
            self.code.write_bytes(content)
            with self.assertRaises(ValueError):
                self.run_task("--collect")
            self.assertFalse(self.out.exists())

    def test_block_symlinks_and_sensitive_names(self):
        with patch.object(runner, "_link", side_effect=lambda p: p == self.code):
            self.code.write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "链接"):
                self.run_task("--collect")
        for name in ["../outside", ".git/config", ".ENV.local", "config/private.PEM", ".ssh/a", "a\\.b", ".aws/a",
                     "aux.py", "com1", "git~1/config", "src/\u202econf.py"]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                runner._check_path(self.repo, name)
        self.assertFalse(self.out.exists())

    def test_invalid_task_identity_never_reaches_git(self):
        for key, value in [("id", "../"), ("baseSha", "HEAD"), ("issue", True), ("repo", "org/.."),
                           ("repo", "org/evil;cmd"), ("schema", "future")]:
            with self.subTest(key=key):
                self.source.write_text(json.dumps({**self.task, key: value}))
                with patch.object(runner, "_git") as git, self.assertRaises(ValueError):
                    self.run_task()
                git.assert_not_called()

    def test_automatic_checkout_retries_failed_fetch_and_only_requests_pinned_commit(self):
        real_git = runner._git
        calls = []
        checkout = (self.home / "ContribLensWorkspaces" / self.task["id"]
                    if os.name == "nt" else self.out.parent / "repo")

        def offline_checkout(repo, *args, **kwargs):
            if args[0] == "fetch":
                calls.append(args)
                self.assertEqual(args[-2:], ("origin", self.task["baseSha"]))
                self.assertIn("--depth=1", args)
                self.assertTrue(kwargs["network"])
                if len(calls) == 1:
                    raise ValueError("network unavailable")
                shutil.copytree(self.repo / ".git" / "objects", repo / ".git" / "objects", dirs_exist_ok=True)
                return b""
            self.assertFalse(kwargs.get("network"))
            return real_git(repo, *args, **kwargs)

        def edit(repo, task, timeout):
            self.assertEqual(repo, checkout)
            (repo / "code.py").write_bytes(b"print(6)")
            return REPORT

        with patch.object(runner, "_git", side_effect=offline_checkout), patch.object(runner, "run_codex", side_effect=edit):
            with self.assertRaisesRegex(ValueError, "network"):
                runner.main([str(self.source)])
            self.assertFalse(checkout.exists())
            self.assertFalse(list(checkout.parent.glob(".checkout-*")))
            runner.main([str(self.source)])
            self.assertEqual(len(calls), 2)
        self.assertEqual(self.code.read_bytes(), b"print(0)")
        self.assertIn("+print(6)", json.loads(self.out.read_text(encoding="utf-8"))["patch"])

    def test_collect_accepts_public_links_but_blocks_local_paths_and_credentials(self):
        self.code.write_bytes(b"print(1)")
        report = self.home / "report.json"
        for scheme in ("http", "https"):
            verification = f"Tests passed. {scheme}://github.com/org/app/actions/runs/123"
            report.write_text(json.dumps({**REPORT, "verification": verification}))
            self.assertEqual(self.run_task("--collect", "--report", str(report))["verification"], verification)
        for text in ("See C:/project/app.py", "(D:\\src\\file)", "https://user:password@example.org/", "Bearer secret"):
            with self.subTest(text=text), self.assertRaises(ValueError):
                runner.validate_report({**REPORT, "verification": text})

    def test_reject_bad_or_private_report(self):
        for fields in [{"verification": "仅本地"}, {"verification": "Used /home/user/project"},
                       {"verification": "Ran C:\\example\\script"}, {"summary": ""},
                       {"tests": [{"command": "pytest", "status": "incomplete", "detail": ""}]},
                       {"risks": ["risk"] * 21}, {"summary": "a" * 2001}]:
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                runner.validate_report({**REPORT, **fields})

    def test_background_runner_consumes_only_completed_event_types(self):
        def spawn(args, **kwargs):
            self.assertEqual(args[-2:], ["--json", "-"])
            self.assertEqual(args[args.index("--sandbox") + 1], "workspace-write")
            self.assertNotIn("shell", kwargs)
            self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)
            report = Path(args[args.index("--output-last-message") + 1])
            report.write_text(json.dumps(REPORT), encoding="utf-8")
            proc = MagicMock(returncode=0)
            proc.__enter__.return_value = proc
            proc.stdout = [
                b'not-json\n',
                b'{"type":"item.started","item":{"type":"command_execution"}}\n',
                b'{"type":"item.completed","item":{"type":"command_execution","command":"PRIVATE"}}\n',
                b'{"type":"item.completed","item":{"type":"agent_message","text":"PRIVATE"}}\n',
                b'{"type":"item.completed","item":{"type":"file_change"}}\n',
            ]
            return proc
        events = []
        with patch.object(shutil, "which", return_value="fake"), patch.object(subprocess, "Popen", side_effect=spawn):
            self.assertEqual(runner.run_codex(self.repo, self.task, 1, progress=events.append), REPORT)
        self.assertEqual(events, ["command_execution", "file_change"])

    def test_runner_uses_stdin_sandbox_and_schema_no_agent_failure_as_success(self):
        self.enterContext(patch.dict(os.environ, {"GITHUB_TOKEN": "private", "GIT_DIR": "/outer",
                                                 "DEEPSEEK_API_KEY": "private", "DATABASE_URL": "private"}))
        def fake(cmd, **kwargs):
            self.assertFalse({"GITHUB_TOKEN", "GIT_DIR", "DEEPSEEK_API_KEY", "DATABASE_URL"} & kwargs["env"].keys())
            self.assertNotIn("--dangerously-bypass-approvals-and-sandbox", cmd)
            self.assertIn('model_reasoning_effort="medium"', cmd)
            self.assertEqual("windows.sandbox=unelevated" in cmd, os.name == "nt")
            self.assertEqual("approval_policy=never" in cmd, os.name == "nt")
            self.assertEqual(cmd[cmd.index("--sandbox") + 1], "workspace-write")
            self.assertEqual(cmd[cmd.index("--cd") + 1], str(self.repo))
            self.assertEqual(cmd[-1], "-")
            self.assertIn(self.task["prompt"].encode(), kwargs["input"])
            self.assertNotIn("shell", kwargs)
            self.assertEqual(kwargs["timeout"], 42)
            schema = Path(cmd[cmd.index("--output-schema") + 1])
            self.assertEqual(json.loads(schema.read_text()), runner.REPORT_SCHEMA)
            output = Path(cmd[cmd.index("--output-last-message") + 1])
            output.write_text(json.dumps(REPORT))
            return subprocess.CompletedProcess(cmd, 17)
        with patch.object(shutil, "which", return_value="fake"), patch.object(subprocess, "run", side_effect=fake):
            with self.assertRaisesRegex(ValueError, "17"):
                runner.run_codex(self.repo, self.task, 42)
        with patch.object(shutil, "which", return_value="fake"), patch.object(
                subprocess, "run", side_effect=subprocess.TimeoutExpired("fake", 42)):
            with self.assertRaisesRegex(ValueError, "42 秒"):
                runner.run_codex(self.repo, self.task, 42)
        self.assertFalse(self.out.exists())


if __name__ == "__main__":
    unittest.main()
