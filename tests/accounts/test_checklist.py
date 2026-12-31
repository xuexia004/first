"""The checklist can point only to public, verified files from the requested commit."""
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import server
from backend.app import create_app
from backend.guide_cache import GuideCache
from server import ScanError

REPO = "Team/Project"
REF = "a" * 40
PATH = "CONTRIBUTING.rst"
REQUEST = dict(repo=REPO, ref=REF, provider="deepseek")
ENDPOINT = "/api/contribution-checklist"
GUIDE = dict(repo=REPO, ref=REF, status="ready", files=[dict(
    kind="guide", path=PATH, url=f"https://github.com/{REPO}/blob/{REF}/{PATH}",
    sha="b" * 40, truncated=False,
    content="Example\nDuplicate\nRun tox -e tests.\nCredit AI tools.\nDuplicate\n",
)])
TESTS = dict(stage="验证", text="运行 tox -e tests 测试。", path=PATH, quote="Run tox -e tests.")
CREDIT = dict(stage="参与限制", text="注明 AI 工具。", path=PATH, quote="Credit AI tools.")


class Checklist(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, DATABASE_URL=""))
        self.client = self.enterContext(TestClient(create_app()))
        self.read = self.enterContext(patch("backend.contributing.read", return_value=GUIDE))
        self.enterContext(patch("assistant_local.capabilities", return_value={
            "providers": [dict(id="deepseek", model="test")]}))
        self.api = self.enterContext(patch("assistant_local._completion"))

    def test_sources_from_server_only_strict_quotes_and_limit(self):
        self.api.return_value = {"items": [TESTS, CREDIT, dict(CREDIT, path="README.md"),
            dict(TESTS, quote="Duplicate"), dict(TESTS, text="Run tox"), dict(CREDIT, quote="not real")]}
        response = self.client.post(ENDPOINT, json=REQUEST)
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["ref"], REF)
        self.assertTrue(data["partial"])
        self.assertEqual([i["line"] for i in data["items"]], [4, 3])
        self.assertNotIn("quote", data["items"][0])
        self.assertIs(server.POST_SLOTS[ENDPOINT], server.MODEL_SLOT)
        self.assertIn("Run tox", self.api.call_args.args[1][1]["content"])

    def test_invalid_payload_mismatch_or_missing_never_calls_provider(self):
        for invalid in [dict(REQUEST, files=[]), dict(REQUEST, ref="main"), dict(REQUEST, provider="other"), {}]:
            self.assertEqual(self.client.post(ENDPOINT, json=invalid).status_code, 400)
        self.assertEqual(self.client.post(ENDPOINT, json=REQUEST, headers={"Origin": "https://other.test"}).status_code, 403)
        for invalid in [dict(GUIDE, files=[]), dict(GUIDE, ref="b" * 40), dict(GUIDE, repo="other/b")]:
            self.read.return_value = invalid
            self.assertEqual(self.client.post(ENDPOINT, json=REQUEST).status_code, 400)
        self.api.assert_not_called()

    def test_empty_or_ungrounded_results_fail_explicitly(self):
        for invalid in [[], [None], [dict(TESTS, quote="No such line")]]:
            self.api.return_value = {"items": invalid}
            self.assertEqual(self.client.post(ENDPOINT, json=REQUEST).status_code, 400)

    def test_wrapped_rst_citation_uses_first_line(self):
        self.api.return_value = {"items": [dict(TESTS, quote="tox -e tests. Credit AI")]}
        response = self.client.post(ENDPOINT, json=REQUEST)
        self.assertEqual(response.json()["items"][0]["line"], 3)
        self.assertFalse(response.json()["partial"])

    def test_pinned_survives_restart_and_head_is_marked_stale_during_outage(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        cache = GuideCache(root)
        old = dict(GUIDE, fetchedAt=time.time() - 600)
        cache.remember(old, head=True)
        self.read.side_effect = ScanError(429, "quota")
        restored = GuideCache(root)
        self.assertEqual(restored.read(REPO, REF), old)
        self.read.assert_not_called()
        self.assertTrue(restored.read(REPO)["stale"])
        with self.assertRaises(ScanError):
            restored.read(REPO, "c" * 40)
        with self.assertRaises(ScanError):
            restored.read("Other/Repo", REF)
        with patch("backend.guide_cache.time.time", return_value=time.time() + 86400):
            with self.assertRaises(ScanError):
                restored.read(REPO)
        self.read.side_effect = ScanError(404, "missing")
        with self.assertRaises(ScanError):
            restored.read(REPO)
