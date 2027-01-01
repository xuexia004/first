"""Exercise account boundaries and lifecycle without invoking a model or a container."""
import hashlib
from importlib.util import find_spec
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch, Mock

if not all(find_spec(name) for name in ("fastapi", "httpx", "sqlalchemy", "uvicorn")):
    raise unittest.SkipTest("Full workspace dependencies required")

from fastapi.testclient import TestClient

from backend.app import create_app
from backend import local_jobs, job_worker
from contriblens_codex import _save

ORIGIN = "http://127.0.0.1:3000"
URL = "/api/local-jobs"
KEY = "1" * 32
TASK = {"schema": "contriblens.codex.task.v1", "id": "2" * 32, "baseSha": "3" * 40,
        "baseBranch": "main", "repo": "org/project", "issue": 2, "title": "test", "prompt": "Fix."}
CODEX = {"kind": "codex", "task": TASK}
DIFF = "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n"
VERIFY = {"kind": "verify", "repo": TASK["repo"], "issue": 2, "baseSha": TASK["baseSha"],
          "profile": "node", "patch": DIFF, "patchSha256": hashlib.sha256(DIFF.encode()).hexdigest()}


class Jobs(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, APP_ORIGIN=ORIGIN, DATABASE_URL="", GITHUB_CLIENT_ID="",
                                     GITHUB_CLIENT_SECRET="", GITHUB_APP_SETUP_DIR="",
                                     CONTRIBLENS_HTTPS_EDGE="", CONTRIBLENS_TRUSTED_PROXY=""))
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.launch = self.enterContext(patch.object(local_jobs, "launch"))
        self.stop = self.enterContext(patch.object(local_jobs, "_terminate"))
        self.app = create_app(self.home)
        self.client = self.enterContext(TestClient(self.app, base_url=ORIGIN, client=("127.0.0.1", 1234),
                                                   headers={"Origin": ORIGIN}))

    def login(self, name="Alice"):
        self.client.cookies.clear()
        response = self.client.post("/api/auth/local/register", json={"username": name, "password": "local-only-example"})
        self.assertEqual(response.status_code, 201)
        self.client.headers.update({"X-CSRF-Token": self.client.get("/api/session").json()["csrf"]})

    def post(self, action, key=KEY, **extra):
        return self.client.post(URL, json={"action": action, "id": key, **extra})

    def wait(self, expected):
        for _ in range(100):
            state = self.post("status").json()
            if state.get("state") == expected:
                return state
            time.sleep(0.02)
        self.fail(str(state))

    def test_direct_session_origin_and_csrf_required(self):
        self.assertIn(self.post("start", spec=CODEX).status_code, (401, 403))
        self.login()
        for headers in ({"Origin": "http://other.example"}, {"Via": "proxy"}, {"X-CSRF-Token": "incorrect"},
                        {"X-Forwarded-For": "127.0.0.1"}):
            res = self.client.post(URL, headers=headers, json={"action": "start", "id": KEY, "spec": CODEX})
            self.assertEqual(res.status_code, 403, (headers, res.text))
        self.launch.assert_not_called()

    def test_bound_result_persists_across_restart_and_is_account_private(self):
        def complete(root):
            _save(root / "progress.json", b'{"phase":"collect","commands":2}')
            _save(root / "result.json", b'{"ok":true}')
            return Mock(returncode=0, poll=Mock(return_value=0))
        self.launch.side_effect = complete
        self.login()
        self.assertEqual(self.post("start", spec=CODEX).json()["state"], "running")
        self.assertEqual(self.wait("done")["commands"], 2)
        self.assertEqual(self.post("result").json(), {"ok": True})
        root = self.launch.call_args.args[0]
        self.assertFalse((root / "input.json").exists())
        self.assertEqual(self.post("start", spec=CODEX).status_code, 409)
        jobs = local_jobs.LocalJobs(self.home)
        self.assertEqual(jobs.request(root.parent.name, {"action": "result", "id": KEY}), {"ok": True})
        self.login("Bob")
        for action in ("result", "cancel", "status"):
            self.assertEqual(self.post(action).status_code, 404)

    def test_cancel_duplicate_and_restart(self):
        self.login()
        self.launch.return_value.poll.return_value = None
        self.assertEqual(self.post("start", spec=VERIFY).status_code, 200)
        self.assertEqual(self.post("start", "4" * 32, spec=CODEX).status_code, 409)
        self.assertEqual(self.post("result").status_code, 409)
        self.post("cancel")
        self.wait("cancelled")
        self.stop.assert_called_once_with(self.launch.return_value)
        root = self.launch.call_args.args[0]
        local_jobs._store(root, {"id": KEY, "state": "running"})
        self.wait("interrupted")
        self.assertEqual(self.post("result").status_code, 409)

    def test_fixed_profiles_and_immutable_task(self):
        self.login()
        for spec in (dict(VERIFY, command="custom"), dict(VERIFY, profile="other"), dict(VERIFY, patch="bad"),
                     dict(VERIFY, baseSha="main"), dict(CODEX, task=dict(TASK, repo="../other")),
                     dict(CODEX, task=dict(TASK, initialPatch=DIFF)), dict(CODEX, task=dict(TASK, issue=True))):
            self.assertEqual(self.post("start", spec=spec).status_code, 400)
        self.assertEqual(self.post("status", "../" + KEY).status_code, 400)
        self.launch.assert_not_called()

    def test_worker_has_actionable_environment_error_before_checkout(self):
        with patch.object(job_worker.shutil, "which", return_value=None), patch.object(job_worker.runner, "checkout") as git:
            for spec, name in ((CODEX, "Codex"), (VERIFY, "Docker")):
                with self.assertRaisesRegex(ValueError, name):
                    job_worker.execute(self.home, spec)
            git.assert_not_called()

    def test_forced_stop_only_reaps_the_worker_checkout_and_its_container(self):
        name = "contriblens-" + "b" * 32
        private = self.home / ("job-" + "a" * 32)
        private.mkdir()
        (private / "tracked").touch()
        sibling = self.home / "keep"
        sibling.mkdir()
        def mark(folder):
            _save(self.home / "resources.json", json.dumps({"folder": folder, "container": name}).encode())
        with patch.object(job_worker.subprocess, "run") as docker:
            mark(private.name)
            job_worker.cleanup(self.home, False, stopped=True)
            docker.assert_called_once_with(["docker", "rm", "-f", name], capture_output=True, timeout=12)
            self.assertFalse(private.exists())
            mark("../keep")
            job_worker.cleanup(self.home, False)
            self.assertTrue(sibling.exists())
