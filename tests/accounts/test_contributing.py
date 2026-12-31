"""Contribution instructions from public, pinned, ordinary files only."""
import base64
from concurrent.futures import ThreadPoolExecutor
import os
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend import contributing, discovery
from backend.app import create_app
from server import GitHub, ScanError

REPO = "Example/Project"
REF, ROOT, HIDDEN, DOCS, FOLDER, BLOB = (c * 40 for c in "abcdef")
META = dict(full_name=REPO, default_branch="main", private=False, stargazers_count=1,
            forks_count=1, open_issues_count=1, archived=False, updated_at="2026-01-01")
QUERY = "/api/contributing?repo=example%2Fproject"


def entry(name, folder=None, **kwargs):
    row = dict(path=name, type="tree" if folder else "blob", mode="040000" if folder else "100644",
               sha=folder or BLOB, size=20)
    return {**row, **kwargs}


def document(name, content="Instructions\n", **kwargs):
    raw = content.encode()
    row = dict(type="file", path=name, sha=BLOB, size=len(raw), encoding="base64",
               content=base64.b64encode(raw).decode())
    return {**row, **kwargs}


class PublicContributing(unittest.TestCase):
    def setUp(self):
        for cached in (discovery._repository, contributing._snapshot):
            cached.cache_clear()
            self.addCleanup(cached.cache_clear)
        self.enterContext(patch.dict(os.environ, DATABASE_URL=""))
        self.client = self.enterContext(TestClient(create_app()))
        self.trees = {ROOT: []}
        self.documents = {}
        self.get = self.enterContext(patch.object(GitHub, "get", side_effect=self.github))

    def github(self, path):
        if path == "/repos/" + REPO.lower():
            return META, False
        if "/commits?" in path:
            return [{"sha": REF, "commit": {"tree": {"sha": ROOT}}}], False
        if "/git/trees/" in path:
            sha = path.split("/")[-1]
            return {"tree": self.trees[sha], "truncated": False, "sha": sha}, False
        if "/contents/" in path:
            name, ref = path.split("/contents/")[1].split("?ref=")
            self.assertEqual(ref, REF)
            return self.documents[name], False
        self.fail(path)

    def test_pinned_files_and_concurrent_opens_share_one_lookup(self):
        self.trees[ROOT] = [entry("CONTRIBUTING.rst"), entry(".github", HIDDEN), entry("docs", DOCS)]
        self.trees[HIDDEN] = [entry("PULL_REQUEST_TEMPLATE.md")]
        for path in ("CONTRIBUTING.rst", ".github/PULL_REQUEST_TEMPLATE.md"):
            self.documents[path] = document(path, "Rules\n\nUse tests.\n")
        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(contributing.read, [REPO] * 6))
        data = self.client.get(QUERY + "&ref=" + REF.upper()).json()
        self.assertTrue(all(item == data for item in results))
        self.assertEqual((data["repo"], data["ref"], data["status"]), (REPO, REF, "ready"))
        self.assertEqual([f["kind"] for f in data["files"]], ["guide", "template"])
        self.assertEqual([f["path"] for f in data["files"]], list(self.documents))
        for f in data["files"]:
            self.assertEqual(f["url"], f"https://github.com/{REPO}/blob/{REF}/{f['path']}")
            self.assertEqual(f["sha"], BLOB)
            self.assertFalse(f["truncated"])
            self.assertEqual(f["content"], "Rules\n\nUse tests.\n")
        self.assertEqual(self.get.call_count, 6)  # meta, head, two directory trees, two files

    def test_docs_and_template_directory_without_guessing_paths(self):
        self.trees[ROOT] = [entry("Docs", DOCS), entry(".github", HIDDEN)]
        self.trees[DOCS] = [entry("contributing.MD")]
        self.trees[HIDDEN] = [entry("pull_request_template", FOLDER)]
        self.trees[FOLDER] = [entry("bug.md"), entry("unsafe.exe")]
        paths = ["Docs/contributing.MD", ".github/pull_request_template/bug.md"]
        self.documents = {p: document(p) for p in paths}
        result = contributing.read(REPO)
        self.assertEqual(result["status"], "ready")
        self.assertEqual([f["path"] for f in result["files"]], paths)

    def test_missing_is_distinct_from_unavailable_and_cache_expires(self):
        with patch.object(contributing, "monotonic", return_value=100) as now:
            result = contributing.read(REPO)
            self.assertEqual(result["status"], "missing")
            self.assertEqual(result["files"], [])
            self.trees[ROOT] = [entry("CONTRIBUTING.md", mode="120000"),
                                entry("PULL_REQUEST_TEMPLATE.md", size=200000)]
            self.assertEqual(contributing.read(REPO), result)
            now.return_value += 301
            broken = contributing.read(REPO)
        self.assertEqual(broken["status"], "unavailable")
        self.assertTrue(broken["reason"])
        self.assertFalse(broken["files"])
        self.assertFalse(any("/contents/" in call.args[0] for call in self.get.call_args_list))

    def test_public_refresh_rechecks_after_thirty_seconds_and_respects_retry_after(self):
        with patch.object(contributing, "monotonic", return_value=100) as now:
            self.assertEqual(self.client.get(QUERY).json()["status"], "missing")
            url = QUERY + "&refresh=1"
            now.return_value += 29
            self.assertEqual(self.client.get(url).json()["status"], "missing")
            self.assertEqual(self.get.call_count, 3)
            now.return_value += 1
            self.get.side_effect = ScanError(429, "limited", retry_after=121)
            reply = self.client.get(url)
            self.assertEqual(reply.status_code, 429)
            self.assertEqual(reply.headers["Retry-After"], "121")
            now.return_value += 120
            self.assertEqual(self.client.get(url).headers["Retry-After"], "1")
            self.assertEqual(self.get.call_count, 4)
            self.get.side_effect = self.github
            now.return_value += 1
            self.assertEqual(self.client.get(url).json()["status"], "missing")

    def test_precedence_truncation_and_mismatched_blobs(self):
        self.trees[ROOT] = [None, entry(".github", HIDDEN), entry("CONTRIBUTING.rst"),
                            entry("PULL_REQUEST_TEMPLATE.md")]
        self.trees[HIDDEN] = [entry("CONTRIBUTING.md")]
        path = ".github/CONTRIBUTING.md"
        self.documents[path] = document(path, "A line\n" * 10000)
        self.documents["PULL_REQUEST_TEMPLATE.md"] = document("PULL_REQUEST_TEMPLATE.md", sha=FOLDER)
        self.documents["CONTRIBUTING.rst"] = document("CONTRIBUTING.rst")
        result = contributing.read(REPO)
        self.assertEqual(result["status"], "partial")
        first, second = result["files"]
        self.assertEqual(first["path"], path)
        self.assertTrue(first["truncated"])
        self.assertLessEqual(len(first["content"]), 65536)
        self.assertTrue(first["content"].endswith("\n"))
        self.assertEqual(second["path"], "CONTRIBUTING.rst")

    def test_mismatched_pin_stops_before_index(self):
        response = self.client.get(QUERY + "&ref=" + FOLDER)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(self.get.call_count, 2)
        self.assertIn("sha=" + FOLDER, self.get.call_args.args[0])

    def test_validation_before_upstream_and_private_rejection(self):
        for query in (QUERY + "&ref=", QUERY + "&ref=HEAD", QUERY + "&repo=a/b", QUERY + "&path=README", QUERY + "&refresh=2",
                      "/api/contributing?repo=../secret", "/api/contributing"):
            self.assertEqual(self.client.get(query).status_code, 400)
        self.assertEqual(self.client.get(QUERY, headers={"Sec-Fetch-Site": "cross-site"}).status_code, 403)
        self.get.assert_not_called()
        self.get.side_effect = [({**META, "private": True}, False)]
        self.assertEqual(self.client.get(QUERY).status_code, 404)
        self.get.assert_called_once()

    def test_rate_limit_is_not_missing_and_has_backoff(self):
        self.get.side_effect = ScanError(429, "limited")
        for _ in range(2):
            response = self.client.get(QUERY)
            self.assertEqual(response.status_code, 429)
            self.assertEqual(response.json(), {"error": "limited"})
        self.get.assert_called_once()
