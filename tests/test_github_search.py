"""Offline coverage for the GitHub search API and lazy evidence retrieval."""

import http.client
import json
import threading
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import github_search as gh
import server


def issue(number=1, repo="demo/tool", **changes):
    return {
        "number": number, "title": "Open task", "body": None, "state": "open", "comments": 0,
        "labels": [{"name": "good first issue"}], "assignees": [{"login": "alice"}],
        "updated_at": "2026-01-01T00:00:00Z", "html_url": f"https://github.com/{repo}/issues/{number}",
        "repository_url": f"https://api.github.com/repos/{repo}", **changes,
    }


def results(*items, incomplete=False):
    return {"items": list(items), "total_count": len(items), "incomplete_results": incomplete}, False


META = ({"private": False, "full_name": "demo/tool", "language": "TypeScript"}, False)


class SearchTests(unittest.TestCase):
    def setUp(self):
        gh._search.cache_clear()
        self.addCleanup(gh._search.cache_clear)
        self.get = self.enterContext(patch.object(gh.GitHub, "get"))

    def test_quoted_terms_are_encoded_and_one_request_covers_all_results(self):
        query = 'C# & Rust language:"C++" label:"good first issue" no:assignee'
        self.get.return_value = results(issue(), issue(repo="b/lib"))
        result = gh.search(query)
        path = urlsplit(self.get.call_args.args[0])
        self.assertEqual(path.path, "/search/issues")
        self.assertEqual(parse_qs(path.query), {"q": ["is:issue is:open " + query], "per_page": ["12"]})
        self.assertEqual(result["query"], query)
        self.assertEqual([i["repo"] for i in result["issues"]], ["demo/tool", "b/lib"])
        first = result["issues"][0]
        self.assertEqual(first["language"], "C++")
        self.assertEqual(first["labels"], ["good first issue"])
        self.assertEqual(first["assignees"], ["alice"])
        self.assertTrue(first["pending"])
        self.assertIsNone(first["prs"])
        self.assertIsNone(first["discussion"])
        self.get.assert_called_once()

    def test_quoted_phrases_are_literals_but_quoted_qualifier_values_still_count(self):
        self.get.return_value = results(issue())
        for phrase in ('"repo:invalid"', '"is:closed"', '"is:open"', '"is:issue"', '"language:Python"',
                       '("is:private")', r'"example \"is:closed\" syntax"'):
            with self.subTest(phrase=phrase):
                query = 'repo:cli/cli ' + phrase
                result = gh.search(query)
                params = parse_qs(urlsplit(self.get.call_args.args[0]).query)
                self.assertEqual(params["q"], ["is:issue is:open " + query])
                self.assertEqual(result["issues"][0]["language"], "")
        query = 'repo:"cli/cli" language:"Python" "OR"'
        self.assertEqual(gh.search(query)["issues"][0]["language"], "Python")
        for query in ('repo:invalid', 'is:closed', 'repo:"invalid"', 'is:"closed"', '"literal" is:closed'):
            with self.subTest(query=query), self.assertRaises(gh.ScanError):
                gh.search(query)

    def test_search_cache_and_window(self):
        self.get.return_value = results(*(issue(k) for k in range(1, 16)), incomplete=True)
        with patch.object(gh.time, "monotonic", return_value=100):
            for _ in range(2):
                result = gh.search("is:issue is:open repo:demo/tool")
            self.get.assert_called_once()
        with patch.object(gh.time, "monotonic", return_value=161):
            gh.search("is:issue is:open repo:demo/tool")
            self.assertEqual(self.get.call_count, 2)
        self.assertEqual(len(result["issues"]), 12)
        self.assertEqual(result["total"], 15)
        self.assertTrue(result["incomplete"])
        self.assertEqual(result["issues"][0]["language"], "")

    def test_conflicting_or_malformed_query_never_reaches_network(self):
        for query in ("", " "*5, "a"*257, 'label:"missing', "is:pr", "type:pr", "foo IS:Private",
                      "state:closed", "-is:issue", "repo:foo/..", "repo:a/b?x", "a\nb"):
            with self.subTest(query=query), self.assertRaises(gh.ScanError) as exc:
                gh.search(query)
            self.assertEqual(exc.exception.status, 400)
        self.get.assert_not_called()

    def test_untrusted_results_are_discarded(self):
        self.get.return_value = results(
            issue(), issue(), issue(2, state="closed"), issue(3, pull_request={}),
            issue(4, repo="a/.."), issue(5, html_url="https://example.org/"),
            issue(6, repository_url="https://example.org/demo/tool"), issue(7, title=[]),
        )
        result = gh.search("docs")
        self.assertTrue(result["incomplete"])
        self.assertEqual([i["number"] for i in result["issues"]], [1])

    def test_rate_limit_propagates_without_caching_the_error(self):
        self.get.side_effect = [gh.ScanError(429, "限流"), results()]
        with self.assertRaises(gh.ScanError) as exc:
            gh.search("documentation")
        self.assertEqual(exc.exception.status, 429)
        self.assertEqual(gh.search("documentation")["issues"], [])

    def test_evidence_rechecks_repository_issue_and_timeline(self):
        self.get.side_effect = [META, (issue(), False), ([], False), ([], False)]
        row = gh.evidence("Demo/Tool", "1")
        self.assertNotIn("pending", row)
        self.assertEqual((row["repo"], row["language"]), ("demo/tool", "TypeScript"))
        self.assertEqual((row["prs"], row["discussion"]), ([], []))
        self.get.side_effect = [META, (issue(), False), ([], False), gh.ScanError(429, "限流")]
        row = gh.evidence("demo/tool", 1)
        self.assertEqual((row["prs"], row["discussion"]), (None, None))

    def test_bad_identifiers_and_stale_issues_rejected_before_timeline(self):
        for repo, number in [("a/..", "1"), ("a/b", "-3"), ("a/b", "1?page=2")]:
            with self.assertRaises(gh.ScanError):
                gh.evidence(repo, number)
        self.get.assert_not_called()
        for row in (issue(2), issue(state="closed"), issue(pull_request={}), issue(repo="b/other")):
            self.get.side_effect = [META, (row, False)]
            with self.assertRaises(gh.ScanError) as exc:
                gh.evidence("demo/tool", 1)
            self.assertEqual(exc.exception.status, 409)
        self.get.side_effect = [({"private": True}, False)]
        with self.assertRaises(gh.ScanError) as exc:
            gh.evidence("demo/tool", 1)
        self.assertEqual(exc.exception.status, 404)

    def test_browser_routes_validate_and_return_the_contract(self):
        self.get.side_effect = [results(issue()), META, (issue(), False), ([], False), ([], False)]
        with server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as httpd:
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()

            def request(path, status):
                client = http.client.HTTPConnection(*httpd.server_address, timeout=3)
                try:
                    client.request("GET", path)
                    res = client.getresponse()
                    self.assertEqual(res.status, status)
                    return json.loads(res.read())
                finally:
                    client.close()

            try:
                request("/api/search?q=docs&q=bug", 400)
                request("/api/evidence?repo=demo%2Ftool", 400)
                result = request("/api/search?q=docs", 200)
                self.assertTrue(result["issues"][0]["pending"])
                checked = request("/api/evidence?repo=demo%2Ftool&number=1", 200)
                self.assertEqual(checked["prs"], [])
            finally:
                httpd.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
