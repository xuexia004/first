"""Offline tests for ClickHouse event windows, ranking and cache behavior."""

import http.client
import io
import json
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit

import server
from backend import trends
from investigation import ScanError


class Trends(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(trends, "_CACHE", {}))
        self.opener = self.enterContext(patch.object(trends, "build_opener"))
        self.open = self.opener.return_value.open
        self.until = int(datetime.now(timezone.utc).timestamp()) // 60 * 60

    def row(self, repo="demo/api", count=20, actors=7, bins=7):
        return {"repo": repo, "n": str(count), "actors": actors, "until_ts": self.until,
                "bins": [0] * (bins - 2) + ["1", count - 1]}

    def fixture(self, *rows):
        self.read = self.open.return_value.__enter__.return_value.read
        self.read.return_value = json.dumps({"rows": len(rows), "data": list(rows)}).encode()

    def test_windows_metric_cutoff_and_query_shape(self):
        for metric in ("issues", "stars"):
            for days, periods in (("1", 24), ("7", 7), ("30", 30)):
                with self.subTest(metric=metric, days=days):
                    self.fixture(self.row(bins=periods))
                    result = trends.trends(days, metric)
                    self.assertEqual(result["days"], int(days))
                    self.assertEqual(result["metric"], metric)
                    self.assertFalse(result["stale"])
                    self.assertEqual(datetime.fromisoformat(result["startAt"]).timestamp(),
                                     self.until - int(days) * 86400)
                    self.assertEqual(datetime.fromisoformat(result["endAt"]).timestamp(), self.until)
                    self.assertEqual(result["items"], [{
                        "repo": "demo/api", "url": "https://github.com/demo/api", "count": 20,
                        "actors": 7, "bins": [0] * (periods - 2) + [1, 19],
                    }])
                    req = self.open.call_args.args[0]
                    url = urlsplit(req.full_url)
                    self.assertEqual((url.scheme, url.netloc), ("https", "play.clickhouse.com"))
                    self.assertIsNone(req.get_header("Authorization"))
                    self.assertIsInstance(self.opener.call_args.args[0], server.NoRedirect)
                    query = parse_qs(url.query)["query"][0]
                    self.assertIn(f"INTERVAL {days} DAY", query)
                    self.assertIn("created_at >= start_t AND created_at < cutoff", query)
                    self.assertIn("arrayEnumerateUniq", query)
                    self.assertIn("LIMIT 30 BY actors >= 5", query)
                    if metric == "issues":
                        self.assertIn("event_type = 'IssuesEvent' AND action = 'opened'", query)
                        self.assertIn("uniqExact(number)", query)
                    else:
                        self.assertIn("event_type = 'WatchEvent' AND action = 'started'", query)
                        self.assertIn("uniqExact(id)", query)
        self.assertEqual(self.open.call_count, 6)

    def test_two_rankings_keep_independent_top_thirty(self):
        rows = [self.row(f"org/project-{n}", 100 - n, 1 if n % 2 else 5) for n in range(60)]
        self.fixture(*reversed(rows))
        items = trends.trends()["items"]
        self.assertEqual([i["count"] for i in items[:30]], list(range(100, 70, -1)))
        self.assertEqual([i["count"] for i in items if i["actors"] >= 5], list(range(100, 40, -2)))
        self.assertEqual(len(items), 45)

    def test_accept_only_presets(self):
        for day, metric in [("0", "issues"), ("07", "issues"), ("1", "commits"), ("", "stars"),
                            ("7 or 1", "issues"), ("7", "stars'"), (7, "stars"), ("7", ["issues"])]:
            with self.subTest(day=day, metric=metric), self.assertRaises(ScanError) as error:
                trends.trends(day, metric)
            self.assertEqual(error.exception.status, 400)
        self.open.assert_not_called()

    def test_incomplete_or_untrusted_mirror_rows(self):
        valid = self.row()
        for rows in [
            [], [self.row("../bad")], [self.row("org/..")], [valid, self.row("DEMO/api")],
            [self.row(actors=21)], [self.row(bins=30)], [self.row(actors=True)],
            [{**valid, "n": 900}], [{**valid, "bins": [False, -2, 0, 0, 0, 0, 22]}],
            [{**valid, "until_ts": self.until - 90000}],
            [valid, {**self.row("org/b"), "until_ts": self.until + 1}],
        ]:
            with self.subTest(rows=rows), self.assertRaises(ScanError) as error:
                self.fixture(*rows)
                trends._load("7", "issues")
            self.assertEqual(error.exception.status, 502)

    def test_response_size_and_failure_translation(self):
        self.fixture(self.row())
        self.read.return_value = b" " * (trends._LIMIT + 1)
        with self.assertRaises(ScanError):
            trends._load("7", "issues")
        self.read.assert_called_once_with(trends._LIMIT + 1)
        for failure, expected in [(URLError("private error"), 502), (TimeoutError(), 504),
                                  (HTTPError("", 429, "limited", {}, io.BytesIO()), 429)]:
            self.open.side_effect = failure
            with self.assertRaises(ScanError) as error:
                trends._load("7", "issues")
            self.assertEqual(error.exception.status, expected)
            self.assertNotIn("private error", str(error.exception))

    def test_cache_single_flight_stale_and_recovery(self):
        self.fixture(self.row())
        with patch.object(trends.time, "monotonic", return_value=0) as clock:
            with ThreadPoolExecutor(max_workers=5) as pool:
                batch = list(pool.map(lambda _: trends.trends(), range(10)))
            self.open.assert_called_once()
            self.assertEqual(batch[0], batch[-1])
            self.open.side_effect = TimeoutError()
            clock.return_value = trends._FRESH
            for _ in range(3):
                self.assertEqual(trends.trends(), {**batch[0], "stale": True})
            self.assertFalse(batch[0]["stale"])
            self.assertEqual(self.open.call_count, 2)
            clock.return_value = trends._STALE + 1
            for _ in range(2):
                with self.assertRaises(ScanError) as error:
                    trends.trends()
                self.assertEqual(error.exception.status, 504)
            self.assertEqual(self.open.call_count, 3)
            self.open.side_effect = None
            clock.return_value += trends._RETRY
            self.fixture(self.row(count=42))
            self.assertEqual(trends.trends()["items"][0]["count"], 42)

    def test_guest_endpoint(self):
        with server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as httpd:
            worker = threading.Thread(target=httpd.serve_forever, daemon=True)
            worker.start()
            try:
                for params, status in [("?days=7&days=1", 400), ("?repo=demo/api", 400),
                                       ("?metric=bad", 400), ("?days=7&metric=stars", 200)]:
                    self.fixture(self.row())
                    client = http.client.HTTPConnection(*httpd.server_address, timeout=5)
                    try:
                        client.request("GET", "/api/trends" + params)
                        response = client.getresponse()
                        self.assertEqual(response.status, status)
                        data = json.loads(response.read())
                        if status == 200:
                            self.assertEqual(data["metric"], "stars")
                    finally:
                        client.close()
                self.open.assert_called_once()
            finally:
                httpd.shutdown()
                worker.join()
