"""Keep the desktop guest APIs available after the account service is enabled."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

import server
from backend.app import create_app


class DesktopRoutes(unittest.TestCase):
    def setUp(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (folder / "index.html").write_text("desktop", encoding="utf-8")
        self.enterContext(patch.object(server, "DIST", folder))
        self.enterContext(patch.dict(os.environ, {"DATABASE_URL": "", "GITHUB_CLIENT_SECRET": ""}))
        self.client = self.enterContext(TestClient(create_app()))

    def test_unconfigured_guest(self):
        response = self.client.get("/")
        self.assertEqual(response.text, "desktop")
        self.assertIn("frame-ancestors 'none'", response.headers["content-security-policy"])
        self.assertEqual(self.client.get("/api/session").json(), {"configured": False, "user": None})
        self.assertEqual(self.client.get("/api/health").json()["status"], "ok")
        self.assertEqual(self.client.get("/api/auth/github").status_code, 503)
        self.assertEqual(self.client.get("/api/sync").status_code, 401)
        self.assertEqual(self.client.get("/fake/github").status_code, 404)

    def test_parameters_and_failures(self):
        for path in ["search?q=x&q=y", "context?repo=a/b", "file?repo=a/b&ref=a&path=x&extra=1",
                     "scan?repo=a/b&quick=2", "scan?repo=a/b&quick=1&quick=0", "scan?quick=1"]:
            with self.subTest(path=path):
                self.assertEqual(self.client.get("/api/" + path).status_code, 400)
        with patch("github_search.search", side_effect=server.ScanError(429, "later")):
            response = self.client.get("/api/search?q=term")
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.json()["error"], "later")
        self.assertEqual(response.headers["cache-control"], "no-store")
        with patch("github_search.search", return_value={"total": 0}):
            self.assertEqual(self.client.get("/api/search?q=x").json(), {"total": 0})

    def test_legacy_routes(self):
        with patch("server.investigate", return_value={"ok": True}) as investigate:
            self.assertTrue(self.client.get("/api/pr?repo=a/b&number=11&issue=3").json()["ok"])
            investigate.assert_called_once_with("pr", repo="a/b", number="11", issue="3")
            self.assertTrue(self.client.get("/api/feedback?repo=a/b&number=11&source=inline&page=2").json()["ok"])
            self.assertEqual(self.client.get("/api/pr?repo=a/b&number=11&issue=3&issue=4").status_code, 400)
        with patch("server.investigate", return_value={"ok": True}) as investigate:
            self.assertTrue(self.client.get("/api/pr?repo=a/b&number=11").json()["ok"])
            investigate.assert_called_once_with("pr", repo="a/b", number="11")
        with patch("server.scan", return_value={"total": 13}) as scan:
            self.assertEqual(self.client.get("/api/scan?repo=example/project").json()["total"], 13)
            scan.assert_called_once_with("example/project")
        with patch("server._quick_scan", return_value={"issues": []}) as quick:
            self.assertEqual(self.client.get("/api/scan?repo=Example/project&quick=1").json(), {"issues": []})
            quick.assert_called_once()
            self.assertEqual(quick.call_args.args[0], "example/project")
        with patch("github_search.evidence", return_value={"number": 3}):
            self.assertEqual(self.client.get("/api/evidence?repo=example/project&number=3").json()["number"], 3)

    def test_bounded_json_and_capacity(self):
        endpoint = "/api/lab"
        self.assertEqual(self.client.post(endpoint, content="{}").status_code, 415)
        self.assertEqual(self.client.post(endpoint, json=[]).status_code, 400)
        self.assertEqual(self.client.post(endpoint, json={"data": "x" * server.BODY_LIMIT}).status_code, 413)
        with patch("lab.run_lab", side_effect=ValueError("invalid")):
            self.assertEqual(self.client.post(endpoint, json={}).status_code, 400)
        with patch("lab.run_lab", return_value={"passed": True}):
            self.assertTrue(self.client.post(endpoint, json={}).json()["passed"])

    def test_pr_draft_is_bounded_and_shares_the_model_slot(self):
        data = {"title": "Fix", "summary": "Correct a typo", "mode": "compose"}
        endpoint = "/api/pr-draft"
        with patch("assistant_local._completion") as generate:
            with server.POST_SLOTS["/api/agent"]:
                self.assertEqual(self.client.post(endpoint, json=data).status_code, 429)
            for extra in ({"command": "secret"}, {"body": "private"}, {"summary": "a" * 4001}):
                self.assertEqual(self.client.post(endpoint, json=data | extra).status_code, 400)
            generate.assert_not_called()
            generate.return_value = {"title": "Fix typo", "summary": "Fix the typo.",
                                     "titleZh": "修正拼写", "summaryZh": "修复拼写错误。"}
            result = self.client.post(endpoint, json=data)
            self.assertEqual(result.json(), generate.return_value)
            self.assertIn("no-store", result.headers["cache-control"])
