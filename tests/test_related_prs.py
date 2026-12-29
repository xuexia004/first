"""Offline checks for historical PR candidates found by GitHub issue number."""

import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import github_search as gh

DATE = "2026-04-11T16:37:01Z"


def pull(number, **changes):
    return {
        "number": number, "state": "open", "title": "Related work", "pull_request": {"merged_at": None},
        "repository_url": "https://api.github.com/repos/Demo/Tool",
        "html_url": f"https://github.com/Demo/Tool/pull/{number}", **changes,
    }


def results(*items, incomplete=False, more=False):
    return {"items": list(items), "total_count": len(items) + int(more), "incomplete_results": incomplete}, more


class RelatedPRTests(unittest.TestCase):
    def setUp(self):
        gh._related.cache_clear()
        self.addCleanup(gh._related.cache_clear)
        self.get = self.enterContext(patch.object(gh.GitHub, "get"))

    def test_one_public_repo_search_includes_closed_and_merged_work(self):
        self.get.return_value = results(
            pull(8, title="a" * 300), pull(9, state="closed"),
            pull(10, state="closed", pull_request={"merged_at": DATE}),
        )
        result = gh.related_prs("Demo/Tool", "7")
        self.get.assert_called_once()
        path = urlsplit(self.get.call_args.args[0])
        self.assertEqual(path.path, "/search/issues")
        self.assertEqual(parse_qs(path.query), {
            "q": ["repo:demo/tool is:pr is:public 7 in:title,body,comments"], "per_page": ["12"], "sort": ["updated"]
        })
        self.assertEqual(result, {"incomplete": False, "items": [
            {"number": 8, "title": "a" * 200, "state": "open", "url": "https://github.com/demo/tool/pull/8"},
            {"number": 9, "title": "Related work", "state": "closed", "url": "https://github.com/demo/tool/pull/9"},
            {"number": 10, "title": "Related work", "state": "merged", "url": "https://github.com/demo/tool/pull/10"},
        ]})

    def test_invalid_identifiers_never_reach_github(self):
        for repo, number in (
            ("a/..", "1"), ("a/b is:private", 7), (None, "1"), ("a/b", 0), ("a/b", "01"),
            ("a/b", "7 OR 8"), ("a/b", "12345678901"), ("a/b", True), ("a/b", "7\n"),
        ):
            with self.subTest(repo=repo, number=number), self.assertRaises(gh.ScanError) as error:
                gh.related_prs(repo, number)
            self.assertEqual(error.exception.status, 400)
        self.get.assert_not_called()

    def test_malformed_and_mismatched_rows_leave_only_verified_links(self):
        self.get.return_value = results(
            pull(7), pull(8, state="merged"), pull(9, pull_request=None),
            pull(10, repository_url="https://api.github.com/repos/other/tool"),
            pull(11, html_url="https://example.org/Demo/Tool/pull/11"),
            pull(12, html_url="https://github.com/Demo/Tool/pull/123"),
            pull(13, html_url=None), pull(14, title=["not text"]), pull(True), {}, None, pull(15),
        )
        result = gh.related_prs("demo/tool", 7)
        self.assertTrue(result["incomplete"])
        self.assertEqual([row["number"] for row in result["items"]], [15])

    def test_duplicate_or_inconsistent_rows_do_not_overstate_completed_work(self):
        self.get.return_value = results(
            pull(8), pull(8), pull(9, state="closed", pull_request={"merged_at": True}),
            pull(10, state="open", pull_request={"merged_at": DATE}),
            pull(11, state="closed", pull_request={"merged_at": "yesterday"}),
            pull(12, state="closed", pull_request={"merged_at": "2026-05-01T00:00:00"}), pull(13, title="   "),
        )
        result = gh.related_prs("demo/tool", 7)
        self.assertTrue(result["incomplete"])
        self.assertEqual([(row["number"], row["state"]) for row in result["items"]], [(8, "open")])

    def test_truncated_or_partial_responses_are_flagged(self):
        self.get.side_effect = [
            results(*(pull(n) for n in range(20, 33))),
            results(more=True), results(incomplete=True), ({"items": [], "total_count": 0}, False), results(),
        ]
        first = gh.related_prs("demo/tool", 7)
        self.assertEqual([row["number"] for row in first["items"]], list(range(20, 32)))
        self.assertTrue(first["incomplete"])
        for number in (8, 9, 10):
            self.assertEqual(gh.related_prs("demo/tool", number), {"items": [], "incomplete": True})
        self.assertEqual(gh.related_prs("demo/tool", 11), {"items": [], "incomplete": False})

    def test_search_failures_propagate_and_are_never_cached_as_empty_results(self):
        self.get.side_effect = [(None, False), ({"items": {}}, False), gh.ScanError(429, "限流"), results(pull(8))]
        for status in (502, 502, 429):
            with self.assertRaises(gh.ScanError) as error:
                gh.related_prs("demo/tool", 7)
            self.assertEqual(error.exception.status, status)
        self.assertEqual(gh.related_prs("demo/tool", 7)["items"][0]["number"], 8)

    def test_cache_reuses_normalized_identifiers_for_one_five_minute_window(self):
        self.get.return_value = results()
        with patch.object(gh.time, "monotonic", return_value=299):
            gh.related_prs("Demo/Tool", "7")
            gh.related_prs("demo/tool", 7)
            self.get.assert_called_once()
            gh.related_prs("other/tool", 7)
            gh.related_prs("demo/tool", 8)
            self.assertEqual(self.get.call_count, 3)
        with patch.object(gh.time, "monotonic", return_value=300):
            gh.related_prs("demo/tool", 7)
        self.assertEqual(self.get.call_count, 4)
