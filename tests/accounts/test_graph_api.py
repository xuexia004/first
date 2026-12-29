"""Guest access to graph investigations and historical PRs through the ASGI app."""

import os
import tempfile
import threading
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import github_search
import server
from backend import codegraph
from backend.app import create_app
from backend.guard import budget

PREPARE = {"repo": "Demo/Tool", "ref": "a" * 40, "action": "prepare"}
SEARCH = {**PREPARE, "action": "search", "terms": ["run"]}
INSPECT = {**PREPARE, "action": "inspect", "id": "function:" + "1" * 32}
HISTORY = "/api/related-prs?repo=Demo%2FTool&number=7"


class GuestAPI(unittest.TestCase):
    def setUp(self):
        cache = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, DATABASE_URL="", APP_ORIGIN="", CONTRIBLENS_HTTPS_EDGE="",
                                     CONTRIBLENS_TRUSTED_PROXY="", CODEGRAPH_DISABLED="0", CODEGRAPH_CACHE_DIR=cache))
        self.client = self.enterContext(TestClient(create_app()))


class GraphAPI(GuestAPI):
    def setUp(self):
        super().setUp()
        self.prepare = self.enterContext(patch.object(codegraph, "_prepare"))

    def test_guest_can_prepare_search_and_inspect_the_same_revision(self):
        stats = dict(repo=PREPARE["repo"], ref=PREPARE["ref"], cached=False, files=2, nodes=4, edges=3, warnings=[])
        self.prepare.return_value = stats
        response = self.client.post("/api/graph", json=PREPARE)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), stats)
        root, repo, ref = self.prepare.call_args.args
        self.assertEqual((repo, ref), (PREPARE["repo"], PREPARE["ref"]))

        node = dict(id=INSPECT["id"], name="run", kind="function", path="main.py", line=3)
        with patch.object(codegraph, "_read") as read:
            for request, result in (
                (SEARCH, {"nodes": [node]}),
                (INSPECT, {"node": node, "callers": [], "callees": [], "truncated": False}),
            ):
                read.return_value = result
                response = self.client.post("/api/graph", json=request)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers["cache-control"], "no-store")
                self.assertEqual(response.json(), result)
                read.assert_called_with(root, request)
        self.prepare.assert_called_once()

    def test_invalid_payloads_do_not_launch_graph_work(self):
        with patch.object(codegraph, "_read") as read:
            for data in ([], {}, {**PREPARE, "ref": "main"}, {**PREPARE, "terms": ["run"]},
                         {**PREPARE, "extra": True}, {**SEARCH, "terms": ["x"] * 7},
                         {**INSPECT, "id": "run"}, {**INSPECT, "terms": ["run"]}):
                with self.subTest(data=data):
                    response = self.client.post("/api/graph", json=data)
                    self.assertEqual(response.status_code, 400)
                    self.assertIn("error", response.json())
            read.assert_not_called()
        self.prepare.assert_not_called()

    def test_same_origin_and_json_limits_precede_dispatch(self):
        with patch.object(codegraph, "graph") as graph:
            for request, status in (
                (dict(json=PREPARE, headers={"Origin": "https://other.example"}), 403),
                (dict(content="{}", headers={"Content-Type": "text/plain"}), 415),
                (dict(content='{"repo":"a/b","repo":"c/d"}', headers={"Content-Type": "application/json"}), 400),
                (dict(json={**SEARCH, "terms": ["x" * server.BODY_LIMIT]}), 413),
            ):
                response = self.client.post("/api/graph", **request)
                self.assertEqual(response.status_code, status)
                self.assertIn("error", response.json())
            graph.assert_not_called()

    def test_missing_index_and_disabled_service_are_distinguishable(self):
        for request in (SEARCH, INSPECT):
            response = self.client.post("/api/graph", json=request)
            self.assertEqual(response.status_code, 409)
            self.assertIn("error", response.json())
        with patch.dict(os.environ, CODEGRAPH_DISABLED="1"):
            self.assertEqual(self.client.post("/api/graph", json=PREPARE).status_code, 503)
        self.prepare.assert_not_called()

    def test_graph_budget_covers_follow_up_reads_and_never_compresses_snippets(self):
        limit = budget("/api/graph")[1]
        self.prepare.return_value = {"cached": True}
        with patch("backend.guard.monotonic", return_value=100), patch.object(codegraph, "_read") as read:
            read.return_value = {"node": {"snippet": "x" * 1500}}
            self.assertEqual(self.client.post("/api/graph", json=PREPARE).status_code, 200)
            for _ in range(limit - 1):
                response = self.client.post("/api/graph", json=INSPECT, headers={"Accept-Encoding": "gzip"})
                self.assertEqual(response.status_code, 200)
                self.assertNotIn("content-encoding", response.headers)
            response = self.client.post("/api/graph", json=SEARCH)
            self.assertEqual(response.status_code, 429)
            self.assertEqual(response.headers["Retry-After"], "60")
            self.assertEqual(read.call_count, limit - 1)

    def test_busy_capacity_recovers_and_timeout_is_propagated(self):
        slot = threading.BoundedSemaphore(1)
        self.enterContext(patch.dict(server.POST_SLOTS, {"/api/graph": slot}))
        with slot:
            response = self.client.post("/api/graph", json=PREPARE)
            self.assertEqual(response.status_code, 429)
            self.prepare.assert_not_called()
        self.prepare.side_effect = server.ScanError(504, "索引超时")
        response = self.client.post("/api/graph", json=PREPARE)
        self.assertEqual(response.status_code, 504)
        self.assertEqual(response.json(), {"error": "索引超时"})


class RelatedPRsAPI(GuestAPI):
    def setUp(self):
        super().setUp()
        self.lookup = self.enterContext(patch.object(github_search, "_related"))

    def test_guest_gets_history_without_an_issue_scan(self):
        self.lookup.return_value = {"items": [{"number": 9, "title": "Fix", "state": "closed",
                                               "url": "https://github.com/demo/tool/pull/9"}], "incomplete": True}
        response = self.client.get(HISTORY)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.json(), self.lookup.return_value)
        self.assertEqual(self.lookup.call_args.args[:2], ("demo/tool", 7))

    def test_ambiguous_queries_and_cross_site_reads_never_search(self):
        for query in ("", "?repo=a/b", "?number=7", "?number=0&repo=a/b", "?number=7&repo=a/..",
                      "?repo=a/b&number=7&number=7", "?repo=a/b&repo=c/d&number=7", "?number=7&repo=a/b&q=x"):
            with self.subTest(query=query):
                response = self.client.get("/api/related-prs" + query)
                self.assertEqual(response.status_code, 400)
                self.assertIn("error", response.json())
        response = self.client.get(HISTORY, headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(response.status_code, 403)
        self.lookup.assert_not_called()

    def test_github_limit_is_not_an_empty_history(self):
        self.lookup.side_effect = server.ScanError(429, "请稍后重试")
        response = self.client.get(HISTORY)
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.json(), {"error": "请稍后重试"})

    def test_history_shares_the_issue_search_budget(self):
        self.lookup.return_value = {"items": [], "incomplete": False}
        with patch.object(github_search, "search", return_value={"issues": []}):
            self.assertEqual(self.client.get("/api/search?q=docs").status_code, 200)
        limit = budget("/api/search")[1]
        for _ in range(limit - 1):
            self.assertEqual(self.client.get(HISTORY).status_code, 200)
        response = self.client.get(HISTORY)
        self.assertEqual(response.status_code, 429)
        self.assertGreater(int(response.headers["Retry-After"]), 0)
        self.assertEqual(self.lookup.call_count, limit - 1)
