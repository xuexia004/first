"""Offline checks for Star lookup, including partial public search responses."""

import http.client
import json
import threading
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from backend import discovery, stars
from server import GitHub, Handler, ScanError, ThreadingHTTPServer


def row(repo, count):
    return {"full_name": repo, "stargazers_count": count, "private": False}


class StarLookup(unittest.TestCase):
    def setUp(self):
        for lookup in (stars._lookup, stars._search, discovery._repository):
            lookup.cache_clear()
            self.addCleanup(lookup.cache_clear)
        self.get = self.enterContext(patch.object(GitHub, "get"))
        self.clock = self.enterContext(patch.object(stars, "time"))
        self.clock.monotonic.return_value = 100

    def test_invalid_names_and_batch_size_never_query_github(self):
        for names in (
            None, [], "", "org/", "org/..", "org/tool,", "org/a,,org/b",
            "org/a repo:org/b", "org/a,org/b is:private", "org/a\n",
            "https://github.com/org/tool", ",".join(["org/tool"] * 25),
        ):
            with self.subTest(names=names), self.assertRaises(ScanError) as error:
                stars.repo_stars(names)
            self.assertEqual(error.exception.status, 400)
        self.get.assert_not_called()

    def test_full_batch_queries_only_named_public_repositories_including_forks(self):
        names = [f"org/lib-{i:02}" for i in range(24)]
        self.get.return_value = ({"items": [row(name, i) for i, name in enumerate(names)]}, False)
        result = stars.repo_stars(",".join(names))
        self.assertEqual(result["stars"], {name: i for i, name in enumerate(names)})
        self.get.assert_called_once()
        path = urlsplit(self.get.call_args.args[0])
        self.assertEqual(path.path, "/search/repositories")
        self.assertEqual(parse_qs(path.query), {
            "q": [" ".join("repo:" + name for name in names) + " fork:true is:public"],
            "per_page": ["24"],
        })

    def test_single_unique_repo_uses_repository_metadata(self):
        self.get.return_value = ({
            **row("Org/Tool", 321), "forks_count": 5, "open_issues_count": 1,
            "archived": False, "updated_at": "2025-01-01T00:00:00Z", "default_branch": "main",
        }, False)
        self.assertEqual(stars.repo_stars("ORG/tool,org/TOOL"), {"stars": {"org/tool": 321}})
        self.get.assert_called_once_with("/repos/org/tool")

    def test_private_renamed_and_malformed_single_results_are_rejected(self):
        for data, status in (
            ({**row("org/lib", 500), "private": True}, 404),
            (row("new/lib", 500), 404), (None, 502),
        ):
            self.get.return_value = (data, False)
            with self.subTest(data=data), self.assertRaises(ScanError) as error:
                stars.repo_stars("org/lib")
            self.assertEqual(error.exception.status, status)

    def test_zero_is_known_but_missing_unrequested_or_unverified_values_are_omitted(self):
        self.get.return_value = ({"items": [
            row("ORG/Zero", 0), row("org/other", 9000), row("org/..", 4),
            {**row("org/secret", 5), "private": True},
            {"full_name": "org/unknown", "stargazers_count": 4},
            None, [], {}, row(None, 9),
            *[row("org/bad", n) for n in (True, False, -1, 1.5, "123", None)],
        ]}, False)
        names = "org/zero,org/secret,org/unknown,org/bad,org/missing"
        self.assertEqual(stars.repo_stars(names), {"stars": {"org/zero": 0}})

    def test_cache_normalizes_case_order_duplicates_and_expires(self):
        self.get.side_effect = [
            ({"items": [row("a/b", n), row("c/d", 0)]}, False) for n in (10, 11)
        ]
        first = stars.repo_stars("C/d,a/B,a/b")
        self.assertEqual(first, {"stars": {"a/b": 10, "c/d": 0}})
        self.assertEqual(first, stars.repo_stars("a/b,c/d"))
        self.get.assert_called_once()
        self.clock.monotonic.return_value += 600
        self.assertEqual(stars.repo_stars("a/b,c/d")["stars"]["a/b"], 11)
        self.assertEqual(self.get.call_count, 2)

    def test_retry_after_empty_or_partial_response_reaches_github_immediately(self):
        self.get.side_effect = [
            ({"items": []}, False),
            ({"items": [row("a/b", 0)]}, False),
            ({"items": [row("a/b", 0), row("c/d", 4)]}, False),
        ]
        for expected in ({}, {"a/b": 0}, {"a/b": 0, "c/d": 4}, {"a/b": 0, "c/d": 4}):
            self.assertEqual(stars.repo_stars("a/b,c/d")["stars"], expected)
        self.assertEqual(self.get.call_count, 3)

    def test_malformed_responses_and_upstream_errors_are_not_cached(self):
        self.get.side_effect = [
            (None, False), ({}, False), ({"items": {}}, False), ScanError(429, "限流"),
            ({"items": [row("a/b", 10), row("c/d", 1)]}, False),
        ]
        for status in (502, 502, 502, 429):
            with self.assertRaises(ScanError) as error:
                stars.repo_stars("a/b,c/d")
            self.assertEqual(error.exception.status, status)
        self.assertEqual(stars.repo_stars("a/b,c/d"), {"stars": {"a/b": 10, "c/d": 1}})

    def test_guest_server_decodes_repos_and_rejects_duplicate_parameters(self):
        self.get.return_value = ({"items": [row("a/b", 1), row("c/d", 2)]}, False)
        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as host:
            worker = threading.Thread(target=host.serve_forever, args=(0.05,), daemon=True)
            worker.start()
            try:
                for query, status in (("repos=a/b&repos=c/d", 400), ("repos=A%2Fb%2Cc%2Fd", 200)):
                    client = http.client.HTTPConnection(*host.server_address, timeout=3)
                    try:
                        client.request("GET", "/api/repo-stars?" + query)
                        response = client.getresponse()
                        self.assertEqual(response.status, status)
                        self.assertEqual(response.getheader("Cache-Control"), "no-store")
                        body = json.loads(response.read())
                        if status == 200:
                            self.assertEqual(body, {"stars": {"a/b": 1, "c/d": 2}})
                        else:
                            self.get.assert_not_called()
                    finally:
                        client.close()
            finally:
                host.shutdown()
                worker.join()
        self.get.assert_called_once()

    def test_search_rejects_invalid_bounds_and_qualifier_injection(self):
        for args in (
            (), ("", "", "Python"), (None,), (0,), (True,), ("-1",), ("１",), ("1\n",),
            ("1.5",), ("", "1000000000"), ("20", "19"), ("0", "1", []),
            ("1 is:private",), ("0", "", "Rust stars:1"), ("1", "1", "C++,C#"),
        ):
            with self.subTest(args=args), self.assertRaises(ScanError) as error:
                stars.search_repos(*args)
            self.assertEqual(error.exception.status, 400)
        self.get.assert_not_called()

    def test_search_builds_inclusive_ranges_and_normalizes_cache_keys(self):
        self.get.return_value = ({"items": [], "incomplete_results": False}, False)
        for args, expected in (
            (("00001", "", "c++"), "stars:>=1 is:public archived:false language:C++"),
            (("", "0", "C#"), "stars:0..0 is:public archived:false language:C#"),
            (("1", "999999999"), "stars:1..999999999 is:public archived:false"),
        ):
            self.assertEqual(stars.search_repos(*args), {"items": [], "incomplete": False})
            path = urlsplit(self.get.call_args.args[0])
            self.assertEqual(path.path, "/search/repositories")
            params = parse_qs(path.query)
            self.assertEqual(params["q"], [expected])
            self.assertEqual(params["sort"], ["stars"])
            self.assertEqual(params["order"], ["desc"])
        stars.search_repos("1", "", "C++")
        self.assertEqual(self.get.call_count, 3)
        self.clock.monotonic.return_value += 600
        stars.search_repos("1", "", "C++")
        self.assertEqual(self.get.call_count, 4)

    def test_search_omits_unavailable_and_invalid_rows_and_deduplicates_names(self):
        base = {
            **row("org/a", 10), "language": "Go", "archived": False,
            "disabled": False, "has_issues": True,
        }
        rows = [
            None, [], {}, row("org/b", 10),
            *[{**base, **fields, "full_name": f"bad/x{i}"} for i, fields in enumerate([
                {"private": True}, {"archived": True}, {"disabled": True}, {"has_issues": False},
                {"stargazers_count": 11}, {"stargazers_count": 4}, {"stargazers_count": "10"},
                {"language": True}, {"language": "PHP"}, {"language": None},
            ])],
            {**base, "full_name": "org/.."}, {**base, **row("org/b", 5)},
            base, {**base, "full_name": "ORG/A"},
        ]
        self.get.return_value = ({"items": rows, "incomplete_results": True}, False)
        self.assertEqual(stars.search_repos("5", "10", "Go"), {
            "items": [{"repo": "org/a", "stars": 10, "language": "Go"},
                      {"repo": "org/b", "stars": 5, "language": "Go"}],
            "incomplete": True,
        })

    def test_search_limits_to_twelve_and_accepts_null_language_without_filter(self):
        rows = [
            {**row(f"org/x{i}", i), "has_issues": True, "language": None,
             "archived": False, "disabled": False}
            for i in range(14)
        ]
        self.get.return_value = ({"items": rows, "incomplete_results": False}, True)
        result = stars.search_repos("0")
        self.assertEqual(result["items"], [
            {"repo": f"org/x{i}", "stars": i, "language": ""} for i in range(13, 1, -1)
        ])
        self.assertFalse(result["incomplete"])

    def test_search_does_not_cache_upstream_errors(self):
        self.get.side_effect = [({}, False), ScanError(429, "限流"), ({"items": []}, False)]
        for status in (502, 429):
            with self.assertRaises(ScanError) as error:
                stars.search_repos("1")
            self.assertEqual(error.exception.status, status)
        self.assertEqual(stars.search_repos("1"), {"items": [], "incomplete": True})
