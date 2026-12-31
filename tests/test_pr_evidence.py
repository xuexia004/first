"""Replay a missed PR, explicit reference boundaries, and bounded partial reads."""

import unittest
from unittest.mock import patch

import github_search
import server


REPO = "adityaprasad-01/runDelta"
META = {"full_name": REPO, "private": False, "language": "Python"}


def issue(number=3):
    return {
        "number": number, "title": "Document a reproducible example of a failing output check",
        "body": "", "state": "open", "updated_at": "2026-12-27T07:24:46Z",
        "html_url": f"https://github.com/{REPO}/issues/{number}",
        "repository_url": f"https://api.github.com/repos/{REPO}",
        "assignees": [], "labels": [], "comments": 0,
    }


def pull(number=10, body="Closes #3.", title="Show how to reproduce a failing output check"):
    return {
        "number": number, "title": title, "state": "open", "body": body,
        "html_url": f"https://github.com/{REPO}/pull/{number}",
    }


def timeline_pr():
    return {"event": "cross-referenced", "source": {"issue": {**pull(), "pull_request": {"url": "PR"}}}}


class CheckPulls(unittest.TestCase):
    def setUp(self):
        self.get = self.enterContext(patch.object(server.GitHub, "get"))

    def check(self, *pages):
        self.get.side_effect = [(META, False), (issue(), False), *pages]
        return github_search.evidence(REPO, 3)

    def test_rundelta_3_has_explicit_reference_but_no_timeline_link(self):
        # Minimal fields from the release audit. Only #10 says "Closes #3".
        pr13 = pull(13, "<!-- Describe the problem -->", "Document a reproducible --fail-on-change example")
        data = self.check(([{"event": "labeled"}] * 2, False), ([pr13, pull()], False))
        self.assertEqual(data["prCheck"], {"timeline": "complete", "open": "complete"})
        self.assertEqual([(p["number"], p["reference"]) for p in data["prs"]], [(10, "Closes #3")])
        self.assertEqual([p["number"] for p in data["possiblePrs"]], [13])
        self.assertNotIn("body", data["prs"][0])
        self.assertIn("/issues/3/timeline?", self.get.call_args_list[2].args[0])
        self.assertIn("/pulls?state=open&", self.get.call_args_list[3].args[0])

    def test_qualified_references_titles_and_cross_source_deduplication(self):
        rows = [
            pull(10, f"Related to {REPO.upper()}#3"),
            pull(11, f"Fixes https://github.com/{REPO}/issues/3#issuecomment-6"),
            pull(12, None, "Changes (#3)"),
        ]
        result = self.check(([timeline_pr()], False), ([rows[0]], True), (rows[1:], False))
        self.assertEqual(sorted(pr["number"] for pr in result["prs"]), [10, 11, 12])
        self.assertIn("&page=2", self.get.call_args_list[4].args[0])
        self.assertEqual(result["possiblePrs"], [])

    def test_different_numbers_repos_code_and_placeholders_do_not_link(self):
        snippets = [
            "Fixes #30 #333 #3x", "Resolves other/runDelta#3", "other/owner/" + REPO + "#3",
            "https://github.com/other/repo/issues/3", "https://othersite.test/#3",
            "<!-- Closes #3 -->", "`Closes #3`", "```txt\nFixes #3\n```", "> Fix #3",
        ]
        rows = [pull(i, text, "Other task") for i, text in enumerate(snippets, 10)]
        row = self.check(([], False), (rows, False))
        self.assertEqual((row["prs"], row["possiblePrs"]), ([], []))

    def test_limits_and_untrusted_rows_never_mean_absence(self):
        for pages, status in [
            ([server.ScanError(429, "limit")], "unavailable"),
            ([(None, False)], "unavailable"),
            ([([{**pull(), "html_url": "https://example.org/pull/10"}], False)], "unavailable"),
            ([([], True), ([], True)], "limited"),
        ]:
            with self.subTest(status=status):
                row = self.check(([], False), *pages)
                self.assertEqual(row["prCheck"], {"open": status, "timeline": "complete"})
                self.assertIsNone(row["prs"])
                self.assertEqual(row["discussion"], [])

    def test_either_source_can_fail_without_erasing_a_confirmed_match(self):
        failed = server.ScanError(504, "timeout")
        for pages in [
            [([timeline_pr()], False), failed],
            [([], False), ([pull()], True), failed],
            [failed, ([pull()], False)],
            [([timeline_pr()], True), ([], True), ([], False)],
        ]:
            with self.subTest(pages=pages):
                row = self.check(*pages)
                self.assertEqual([p["number"] for p in row["prs"]], [10])
                self.assertFalse(all(status == "complete" for status in row["prCheck"].values()))

    def test_scan_shares_snapshot_and_skips_empty_batches(self):
        def route(path):
            if path == "/repos/" + REPO:
                return META, False
            if "/issues?" in path:
                return [issue(i) for i in range(1, 16)], False
            if "/pulls?" in path:
                return [pull(100, "Fixes #3, #5, #7")], False
            if "/timeline?" in path:
                return [], False
            self.fail(path)

        self.get.side_effect = route
        result = server.scan(REPO)
        self.assertEqual([i["number"] for i in result["issues"] if i["prs"]], [3, 5, 7])
        self.assertEqual(sum("/pulls?" in c.args[0] for c in self.get.call_args_list), 1)
        self.get.reset_mock()
        self.get.side_effect = [(META, False), ([], False)]
        self.assertEqual(server.scan(REPO)["issues"], [])
        self.assertEqual(self.get.call_count, 2)
