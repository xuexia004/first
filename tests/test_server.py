"""Offline tests for the public scanner and the same-origin HTTP interface."""

import http.client
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

import server


META = {"full_name": "demo/tool", "private": False, "language": "Python"}


def issue(number, comments=0):
    return {
        "number": number, "title": "索引更新", "body": None, "labels": [{"name": "bug"}],
        "assignees": [{"login": "alice"}], "comments": comments, "updated_at": "2026-01-01T01:00:00Z",
    }


class ResponseTests(unittest.TestCase):
    def test_lab_error_releases_slot_before_sending_response(self):
        handler = object.__new__(server.Handler)
        handler.path = "/api/lab"
        slot = threading.BoundedSemaphore(1)
        def respond(code, _):
            self.assertEqual(code, 413)
            self.assertTrue(slot.acquire(blocking=False))
            slot.release()
        handler.send_json = respond
        with patch.dict(server.POST_SLOTS, {"/api/lab": slot}), patch.object(
            handler, "read_json", side_effect=server.ScanError(413, "too large")
        ):
            handler.do_POST()


class ScanTests(unittest.TestCase):
    def test_quick_preview_skips_evidence_but_preserves_data_for_one_minute(self):
        server._quick_scan.cache_clear()
        self.addCleanup(server._quick_scan.cache_clear)
        rows = [{"number": 18, "pull_request": {}}, *[issue(n) for n in range(17, 0, -1)]]
        with patch.object(server.GitHub, "get", side_effect=[
            (META, False), (rows, True),
            (META, False), ([], False),  # uncached, full scan
            (META, False), ([issue(20)], False),
        ]) as get, patch.object(server.time, "monotonic", return_value=120) as now:
            data = server.scan_request("Demo/Tool", quick="1")
            self.assertEqual(data, server.scan_request("demo/tool", quick="1"))
            self.assertEqual(get.call_count, 2)
            self.assertEqual([i["number"] for i in data["issues"]], list(range(17, 2, -1)))
            for row in data["issues"]:
                self.assertTrue(row["pending"])
                self.assertIsNone(row["prs"])
                self.assertIsNone(row["discussion"])
                self.assertNotIn("prCheck", row)
            self.assertEqual(server.scan_request("demo/tool")["issues"], [])
            now.return_value = 181
            self.assertEqual(server.scan_request("demo/tool", quick="1")["issues"][0]["number"], 20)
            self.assertEqual(get.call_count, 6)

    def test_quick_preview_never_accepts_a_private_or_mismatched_repository(self):
        server._quick_scan.cache_clear()
        self.addCleanup(server._quick_scan.cache_clear)
        for fields in ({"private": True}, {"private": None}, {"full_name": "other/project"}):
            with self.subTest(fields=fields), patch.object(
                server.GitHub, "get", return_value=({**META, **fields}, False)
            ) as get, self.assertRaises(server.ScanError) as exc:
                server.scan_request("demo/tool", quick="1")
            self.assertEqual(exc.exception.status, 404)
            get.assert_called_once()

    def test_untrusted_repo_names_never_reach_network(self):
        with patch.object(server.GitHub, "get") as get:
            for name in ("", "foo", "../foo", "foo/..", "foo/bar?x", "foo/bar#issue",
                         "a/b/c", "https://github.com/foo/bar", "foo/b\n", "foo/%2e%2e"):
                with self.subTest(name=name), self.assertRaises(server.ScanError) as exc:
                    server.scan(name)
                self.assertEqual(exc.exception.status, 400)
            get.assert_not_called()

    def test_excludes_pr_records_and_preserves_cross_repo_evidence(self):
        pr = {
            "event": "cross-referenced",
            "source": {"issue": {
                "number": 7, "title": "fix", "html_url": "https://github.com/other/lib/pull/7",
                "state": "closed", "pull_request": {"merged_at": "2026-02-03T05:00:00Z"},
            }},
        }
        comments = [
            {"event": "commented", "user": {"login": "bob"}, "body": str(n),
             "html_url": f"https://github.com/demo/tool/issues/3#issuecomment-{n}"}
            for n in range(1, 5)
        ]
        pages = [
            (META, False),
            ([{"number": 4, "pull_request": {}}, issue(3, 4)], True),
            ([issue(3, 4)], False),
            ([], False),  # repository-wide open PR snapshot
            ([pr, *comments[:2]], True),
            ([pr, *comments[2:]], False),
        ]
        with patch.object(server.GitHub, "get", side_effect=pages):
            result = server.scan("Demo/tool")
        row, = result["issues"]
        self.assertEqual(row["url"], "https://github.com/demo/tool/issues/3")
        self.assertEqual(row["assignees"], ["alice"])
        self.assertEqual(row["labels"], ["bug"])
        self.assertEqual(row["language"], "Python")
        self.assertEqual(row["body"], "")
        self.assertEqual(row["prs"], [{"number": 7, "title": "fix",
                                      "url": "https://github.com/other/lib/pull/7", "state": "merged"}])
        self.assertEqual([c["body"] for c in row["discussion"]], ["4", "3", "2"])

    def test_complete_empty_timeline_distinct_from_missing_evidence(self):
        for evidence, expected in [
            ([([], False)], ([], [])),
            ([server.ScanError(429, "限流")], (None, None)),
            ([([], True), ([], True)], (None, None)),
            ([([{"event": "cross-referenced", "source": {}}], False)], (None, None)),
        ]:
            pages = [(META, False), ([issue(1)], False), ([], False), *evidence]
            with self.subTest(evidence=evidence), patch.object(server.GitHub, "get", side_effect=pages):
                row = server.scan("demo/tool")["issues"][0]
                self.assertEqual((row["prs"], row["discussion"]), expected)

    def test_limits_results_and_keeps_update_order(self):
        def get(path):
            if path == "/repos/demo/tool":
                return META, False
            if "/timeline?" in path or "/pulls?" in path:
                return [], False
            return [issue(i) for i in range(25, 0, -1)], True

        with patch.object(server.GitHub, "get", side_effect=get):
            result = server.scan("demo/tool")
        self.assertEqual([i["number"] for i in result["issues"]], list(range(25, 10, -1)))

    def test_rate_limit_explains_when_to_retry(self):
        with patch("server.time.time", return_value=200):
            self.assertIn("30 秒", server.rate_message({"X-RateLimit-Reset": "230"}))
            self.assertIn("9 秒", server.rate_message({"X-RateLimit-Reset": "230", "Retry-After": "9"}))
            self.assertEqual(server.rate_delay({"Retry-After": "Thu, 01 Jan 1970 00:04:00 GMT"}), 40)
            self.assertNotIn("秒", server.rate_message({"X-RateLimit-Reset": "120"}))

    def test_retry_after_applies_across_clients_but_not_other_quota_buckets(self):
        with patch("server.time.monotonic", return_value=100) as clock, patch("server.build_opener") as op, \
                patch.dict(server._LIMITED_UNTIL, core=0, search=0):
            request = op.return_value.open
            request.side_effect = HTTPError("https://api.github.com", 429, "limited", {"Retry-After": "9"}, None)
            with self.assertRaises(server.ScanError) as exc:
                server.GitHub().get("/repos/demo/tool")
            self.assertEqual(exc.exception.retry_after, 9)
            request.side_effect = None
            response = request.return_value.__enter__.return_value
            response.read.return_value = b"{}"
            response.headers = {}
            clock.return_value += 8
            with self.assertRaises(server.ScanError) as exc:
                server.GitHub().get("/repos/other/repo")
            self.assertEqual(exc.exception.retry_after, 1)
            request.assert_called_once()
            server.GitHub().get("/search/issues?q=docs")
            clock.return_value += 1
            server.GitHub().get("/repos/other/repo")
            self.assertEqual(request.call_count, 3)

    @patch("server.time.sleep")
    def test_source_read_retry_budget_and_rejections(self, sleep):
        with patch("server.build_opener") as opener, patch("investigation.context", return_value={"ok": True}):
            request = opener.return_value.open
            response = request.return_value
            entered = response.__enter__.return_value
            entered.headers = {}
            entered.read.return_value = json.dumps(META).encode()
            for error in (http.client.RemoteDisconnected(), TimeoutError(), server.URLError("TLS EOF"),
                          HTTPError("https://api.github.com", 503, "offline", {}, None)):
                request.reset_mock()
                request.side_effect = [error, response]
                self.assertEqual(server.investigate("context", "demo/tool", number="1"), {"ok": True})
                self.assertEqual(request.call_count, 2)
                self.assertEqual(request.call_args_list[0].args[0].full_url, request.call_args_list[1].args[0].full_url)
            self.assertEqual(sleep.call_count, 4)
            for status, headers in ((403, {}), (404, {}), (422, {}), (503, {"Retry-After": "60"}), (429, {})):
                request.reset_mock()
                request.side_effect = HTTPError("https://api.github.com", status, "rejected", headers, None)
                with self.assertRaises(server.ScanError) as error:
                    server.investigate("context", "demo/tool", number="1")
                self.assertEqual(error.exception.status, status)
                self.assertEqual(request.call_count, 1)
            self.assertEqual(sleep.call_count, 4)

    def test_feedback_retries_a_dropped_connection_once_but_never_an_http_rejection(self):
        client = server.GitHub()
        client.retry_transport = True
        path = "/repos/demo/tool/issues/1/comments?per_page=100&page=1"
        with patch("server.build_opener") as opener:
            request = opener.return_value.open
            response = request.return_value
            entered = response.__enter__.return_value
            entered.headers = {"Link": '<https://example.invalid/?page=3>; rel="last", <x>; rel="next"'}
            entered.read.return_value = b"[]"
            dropped = server.URLError("TLS EOF")
            request.side_effect = [dropped, response]
            self.assertEqual(client.get(path), ([], True))
            self.assertEqual(client.last_pages[path], 3)
            self.assertEqual([call.args[0].full_url for call in request.call_args_list],
                             ["https://api.github.com" + path] * 2)
            for error, attempts in [(dropped, 2), (HTTPError("https://api.github.com", 403, "no", {}, None), 1)]:
                request.reset_mock()
                request.side_effect = error
                with self.assertRaises(server.ScanError):
                    client.get(path)
                self.assertEqual(request.call_count, attempts)

    def test_rate_limit_stops_follow_up_requests(self):
        client = server.GitHub()
        with patch("server.build_opener") as opener:
            request = opener.return_value.open
            request.side_effect = HTTPError("https://api.github.com", 429, "Too many requests", {}, None)
            for _ in range(2):
                with self.assertRaises(server.ScanError) as exc:
                    client.get("/repos/demo/tool")
                self.assertEqual(exc.exception.status, 429)
            request.assert_called_once()
            self.assertEqual(request.call_args.args[0].get_method(), "GET")
            self.assertEqual(request.call_args.args[0].host, "api.github.com")


class HTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.worker = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.worker.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.worker.join()

    def request(self, path):
        client = http.client.HTTPConnection(*self.httpd.server_address, timeout=3)
        try:
            client.request("GET", path)
            response = client.getresponse()
            return response.status, response.read()
        finally:
            client.close()

    def test_scan_route_success_and_github_error(self):
        with patch.object(server.GitHub, "get", side_effect=[(META, False), ([], False)]):
            status, body = self.request("/api/scan?repo=demo%2Ftool")
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body)["issues"], [])
            self.assertIn("scannedAt", json.loads(body))
        with patch.object(server.GitHub, "get", side_effect=server.ScanError(404, "找不到仓库")):
            status, body = self.request("/api/scan?repo=demo/tool")
            self.assertEqual(status, 404)
            self.assertEqual(json.loads(body), {"error": "找不到仓库"})

    def test_rejects_duplicate_repo_arguments(self):
        status, body = self.request("/api/scan?repo=demo/tool&repo=other/lib")
        self.assertEqual(status, 400)
        self.assertIn("error", json.loads(body))

    def test_quick_scan_dispatch_and_parameter_validation(self):
        with patch.object(server, "_quick_scan", return_value={"issues": []}) as quick:
            self.assertEqual(self.request("/api/scan?repo=Demo/tool&quick=1")[0], 200)
            for suffix in ("quick=no", "quick=1&quick=1", "quick=1&extra=query"):
                self.assertEqual(self.request("/api/scan?repo=demo/tool&" + suffix)[0], 400)
            quick.assert_called_once()
            self.assertEqual(quick.call_args.args[0], "demo/tool")

    def test_serves_only_dist_files(self):
        with tempfile.TemporaryDirectory() as root:
            dist = Path(root) / "dist"
            dist.mkdir()
            (dist / "index.html").write_text("<main>hello</main>")
            (dist.parent / "private").write_text("secret")
            external = "/external"
            try:
                (dist / "external").symlink_to(dist.parent / "private")
            except OSError as exc:
                if getattr(exc, "winerror", None) != 1314:
                    raise
                # Windows without Developer Mode can still test directory escapes.
                import _winapi
                shared = dist.parent / "shared"
                shared.mkdir()
                (shared / "private").write_text("secret")
                _winapi.CreateJunction(str(shared), str(dist / "external"))
                external = "/external/private"
            with patch.object(server, "DIST", dist):
                self.assertEqual(self.request("/"), (200, b"<main>hello</main>"))
                for path in ("/%2e%2e/private", external, "/missing"):
                    self.assertEqual(self.request(path)[0], 404)


if __name__ == "__main__":
    unittest.main()
