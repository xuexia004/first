import hashlib
from importlib.util import find_spec
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

# The standalone guest server has no third-party dependencies.
if not all(find_spec(package) for package in ("fastapi", "httpx", "sqlalchemy", "uvicorn")):
    raise unittest.SkipTest("Full workspace dependencies required")

from fastapi.testclient import TestClient
from backend.app import create_app
from contriblens_cli import handoff


ORIGIN = "http://127.0.0.1:3000"
URL = "/api/codex/result"
TASK = "1" * 32
PATCH = "diff --git a/a b/a\nindex abc1234..def5678 100644\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b\n"
DATA = {
    "schema": "contriblens.codex.result.v1", "id": TASK, "repo": "org/project", "issue": 17,
    "baseSha": "2" * 40, "paths": ["a"], "mode": "manual", "patch": PATCH,
    "patchSha256": hashlib.sha256(PATCH.encode()).hexdigest(), "summary": "修复",
    "verification": "", "tests": [], "risks": [],
}


class CodexResults(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {
            "APP_ORIGIN": ORIGIN, "DATABASE_URL": "", "GITHUB_CLIENT_ID": "", "GITHUB_CLIENT_SECRET": "",
            "GITHUB_APP_SETUP_DIR": "", "CONTRIBLENS_TRUSTED_PROXY": "", "CONTRIBLENS_HTTPS_EDGE": "",
        }))
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.object(Path, "home", return_value=self.home))
        self.path = self.home / ".contriblens" / "codex" / TASK / "result.json"
        self.path.parent.mkdir(parents=True)
        self.raw = json.dumps(DATA, ensure_ascii=False, indent=2).encode()
        self.path.write_bytes(self.raw)
        self.app = create_app(self.home / "data")
        self.client = self.browser(self.app)

    def browser(self, app, peer="127.0.0.1", origin=ORIGIN):
        return self.enterContext(TestClient(app, base_url=ORIGIN, client=(peer, 4567),
                                            headers={"Origin": origin} if origin else {}))

    def test_session_advertises_only_direct_local_collection(self):
        session = "/api/session"
        self.assertTrue(self.browser(self.app, origin=None).get(session).json()["localCodex"])
        self.assertFalse(self.browser(create_app()).get(session).json().get("localCodex"))
        self.assertFalse(self.browser(self.app, peer="192.0.2.1").get(session).json().get("localCodex"))
        for headers in ({"Host": "other.example"}, {"Host": "127.0.0.1:5173"},
                        {"Via": "proxy"}, {"X-Forwarded-Host": "localhost"}):
            self.assertFalse(self.client.get(session, headers=headers).json().get("localCodex"))
        user = {"username": "Alice", "password": "local-only-example"}
        self.assertEqual(self.client.post("/api/auth/local/register", json=user).status_code, 201)
        self.assertTrue(self.client.get(session).json()["localCodex"])

    def test_cli_handoff_is_local_scoped_and_single_use(self):
        url = "/api/verification/result"
        run = {"exitCode": 0, "passed": True, "output": "private"}
        record = {"version": 1, "commit": DATA["baseSha"], "patchSha256": DATA["patchSha256"],
                  "baseline": run, "result": run, "command": "node --test", "image": "node"}
        spec = {"id": handoff(record), "commit": record["commit"], "patchSha256": record["patchSha256"]}
        self.assertRegex(spec["id"], "^[0-9a-f]{32}$")
        for client in (self.browser(self.app, origin=None), self.browser(self.app, origin="http://other.example"),
                       self.browser(self.app, peer="192.0.2.1")):
            self.assertEqual(client.post(url, json=spec).status_code, 403)
        self.assertEqual(self.client.post(url, headers={"Via": "proxy"}, json=spec).status_code, 403)
        self.assertNotEqual(self.browser(create_app()).post(url, json=spec).status_code, 200)
        for change, status in (({"id": "../file"}, 400), ({"path": str(self.path)}, 400),
                               ({"patchSha256": "1" * 64}, 409), ({"commit": "f" * 40}, 409)):
            reply = self.client.post(url, json={**spec, **change})
            self.assertEqual(reply.status_code, status)
            self.assertNotIn("private", reply.text)
        response = self.client.post(url, json=spec)
        self.assertEqual(response.json(), record)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(self.client.post(url, json=spec).status_code, 404)

    def test_cli_handoff_expires_and_rejects_links(self):
        url = "/api/verification/result"
        spec = {"id": handoff({"version": 1}), "commit": DATA["baseSha"], "patchSha256": DATA["patchSha256"]}
        path = self.home / ".contriblens" / "verification" / ("run-" + spec["id"] + ".json")
        os.utime(path, (100, 100))
        self.assertEqual(self.client.post(url, json=spec).status_code, 410)
        handoff({"version": 1})
        self.assertFalse(path.exists())
        self.path.write_text("private", encoding="utf8")
        os.link(self.path, path)
        reply = self.client.post(url, json=spec)
        self.assertEqual(reply.status_code, 400)
        self.assertNotIn("private", reply.text)
        self.assertTrue(path.exists())

    def test_local_result_only_raw_no_cache(self):
        response = self.client.post(URL, json={"id": TASK})
        self.assertEqual(response.content, self.raw)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.headers["content-type"], "application/json")
        self.assertNotIn("content-encoding", response.headers)
        self.assertIn(self.client.get(URL).status_code, (404, 405))
        self.assertEqual(self.browser(create_app()).post(URL, json={"id": TASK}).status_code, 404)
        self.path.unlink()
        response = self.client.post(URL, json={"id": TASK})
        self.assertEqual(response.status_code, 404)
        self.assertIn("error", response.json())

    def test_unmounted_api_does_not_require_frontend_assets(self):
        missing = self.home / "no-frontend-build"
        with patch("server.DIST", missing):
            client = self.browser(create_app())
            for response in (client.get("/api/missing"), client.post(URL, json={"id": TASK})):
                self.assertEqual(response.status_code, 404)
                self.assertIn("error", response.json())
        self.assertFalse(missing.exists())

    def test_loopback_and_origin_required(self):
        for headers in [{"Host": "remote.example"}, {"Origin": "https://remote.example"},
                        {"Forwarded": "for=example"}, {"X-Forwarded-Host": "localhost"},
                        {"Via": "local"}, {"Sec-Fetch-Site": "cross-site"}]:
            self.assertEqual(self.client.post(URL, json={"id": TASK}, headers=headers).status_code, 403)
        for browser in [self.browser(self.app, origin=None), self.browser(self.app, peer="192.0.2.1")]:
            self.assertEqual(browser.post(URL, json={"id": TASK}).status_code, 403)

    def test_no_path_or_arbitrary_file(self):
        for body in [{}, {"id": TASK, "path": "result.json"}, {"id": "../" + TASK}, {"id": 1}]:
            self.assertEqual(self.client.post(URL, json=body).status_code, 400)
        for raw in [b"invalid", b"\xff", self.raw + b" " * (3 * 1024 * 1024)] + [
            json.dumps({**DATA, **bad}).encode() for bad in (
                {"id": "2" * 32}, {"paths": ["../a"]}, {"tests": [None]}, {"mode": "run"},
                {"patchSha256": "0" * 64}, {"private": "never leak"}, {"repo": ["a/b"]})
        ]:
            self.path.write_bytes(raw)
            response = self.client.post(URL, json={"id": TASK})
            self.assertEqual(response.status_code, 400)
            self.assertNotIn("never leak", response.text)
        os.link(self.path, self.home / "hardlink")
        self.path.write_bytes(self.raw)
        self.assertEqual(self.client.post(URL, json={"id": TASK}).status_code, 400)

    def test_directory_link_blocked(self):
        other = self.path.parent.with_name("other")
        self.path.parent.rename(other)
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(other), str(self.path.parent))
        else:
            self.path.parent.symlink_to(other, target_is_directory=True)
        self.assertEqual(self.client.post(URL, json={"id": TASK}).status_code, 400)
