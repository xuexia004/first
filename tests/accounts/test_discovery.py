"""Public read-only discovery, source tracing and chronological Issue history."""
import os
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient

from backend import discovery
from backend.app import create_app
from server import ScanError

REPO = "Owner/Project"
ISSUE = f"https://github.com/{REPO}/issues/7"
DATE = "2026-05-05T00:00:00Z"


def issue(repo=REPO, number=7, **fields):
    return {
        "repository_url": f"https://api.github.com/repos/{repo}",
        "html_url": f"https://github.com/{repo}/issues/{number}",
        "number": number, "state": "open", "title": "Improve the guide", "body": "Full description",
        "labels": [{"name": "documentation"}], "assignees": [], "comments": 0,
        "user": {"login": "contributor"}, "created_at": DATE, "updated_at": DATE, **fields,
    }


def search(*rows, incomplete=False):
    return {"items": list(rows), "total_count": len(rows), "incomplete_results": incomplete}, False


def event(kind, day=6, **fields):
    return {
        "event": kind, "actor": {"login": "person"}, "created_at": f"2026-05-{day:02}T00:00:00Z",
        **fields,
    }


class PublicDiscovery(unittest.TestCase):
    def setUp(self):
        for method in (discovery._repository, discovery._stream, discovery._status):
            method.cache_clear()
            self.addCleanup(method.cache_clear)
        self.enterContext(patch.dict(os.environ, {"DATABASE_URL": ""}))
        self.get = self.enterContext(patch.object(discovery.GitHub, "get"))
        self.client = self.enterContext(TestClient(create_app()))

    def feed_clock(self):
        # Fix only discovery's clocks, not the HTTP client's timeouts. The
        # default rotation is Python, TypeScript and Rust at this timestamp.
        clock = SimpleNamespace(now=100, time=lambda: 0, perf_counter=time.perf_counter)
        clock.monotonic = lambda: clock.now
        self.enterContext(patch.object(discovery, "time", clock))
        return clock

    def test_mixed_candidates_with_bounds_and_short_cache(self):
        def stream(path):
            query = parse_qs(urlsplit(path).query)
            self.assertEqual(query["per_page"], ["30"])
            text = query["q"][0]
            for required in ('is:issue', 'is:open', 'is:public', 'no:assignee', 'label:"good first issue"'):
                self.assertIn(required, text)
            lang = text.split("language:")[1].split(" ")[0]
            # A language such as C++ is not a valid GitHub owner name.
            owner = lang.replace("+", "plus").replace("#", "sharp")
            return search(*(issue(f"{owner}/project{i}", body="x" * 4000) for i in range(30)))

        clock = self.feed_clock()
        self.get.side_effect = stream
        data = discovery.discover("dart")
        self.assertEqual(data, discovery.discover("Dart"))
        self.assertEqual(self.get.call_count, 3)
        self.assertEqual(len(data["issues"]), 90)
        self.assertEqual(data["issues"][0]["language"], "Dart")
        self.assertEqual(len({i["language"] for i in data["issues"]}), 3)
        self.assertFalse(data["partial"])
        self.assertTrue(data["fetchedAt"])
        for item in data["issues"]:
            self.assertLess(len(item["body"]), 2010)
            self.assertTrue(item["pending"])
            self.assertIsNone(item["prs"])
            self.assertIsNone(item["discussion"])
        clock.now = 399
        self.assertEqual(data, discovery.discover("dart"))
        clock.now = 400
        discovery.discover("Dart")
        self.assertFalse(discovery.discover("Dart", refresh="1")["stale"])
        self.assertEqual(self.get.call_count, 6)

    def test_cold_visit_returns_a_partial_batch_and_reuses_unfinished_work(self):
        self.feed_clock()
        release = threading.Event()

        def stream(path):
            lang = parse_qs(urlsplit(path).query)["q"][0].split("language:")[1].split()[0]
            if lang == "Python":
                release.wait(3)
            return search(issue(repo=f"{lang}/app"))

        self.get.side_effect = stream
        try:
            for _ in range(2):
                first = self.client.get("/api/discover").json()
                self.assertTrue(first["refreshing"])
                self.assertTrue(first["partial"])
                self.assertFalse(first["stale"])
                self.assertEqual([i["language"] for i in first["issues"]], ["TypeScript", "Rust"])
        finally:
            release.set()
        complete = self.client.get("/api/discover?refresh=1").json()
        self.assertFalse(complete["refreshing"])
        self.assertFalse(complete["partial"])
        self.assertEqual([i["language"] for i in complete["issues"]], ["Python", "TypeScript", "Rust"])
        self.assertEqual(self.get.call_count, 3)

    def test_expired_batch_returns_while_refresh_is_blocked_then_replaces_snapshot(self):
        clock = self.feed_clock()
        self.get.return_value = search(issue())
        previous = discovery.discover()
        clock.now += 301
        release = threading.Event()

        def stream(path):
            release.wait(3)
            return search(issue(number=8))

        self.get.side_effect = stream
        try:
            for _ in range(3):
                cached = discovery.discover()
                self.assertTrue(cached["refreshing"])
                self.assertTrue(cached["stale"])
                self.assertEqual(cached["fetchedAt"], previous["fetchedAt"])
                self.assertEqual(cached["issues"], previous["issues"])
        finally:
            release.set()
        fresh = discovery.discover(refresh="1")
        self.assertEqual([i["number"] for i in fresh["issues"]], [8])
        self.assertFalse(fresh["stale"])
        self.assertEqual(self.get.call_count, 6)

    def test_explicit_refresh_cooldown_failure_fallback_and_hard_expiry(self):
        clock = self.feed_clock()
        self.get.return_value = search(issue())
        previous = discovery.discover()
        clock.now += 29
        self.assertEqual(previous, discovery.discover(refresh="1"))
        self.assertEqual(self.get.call_count, 3)
        clock.now += 1
        self.get.side_effect = ScanError(429, "limited")
        for _ in range(2):
            cached = discovery.discover(refresh="1")
            self.assertTrue(cached["stale"])
            self.assertTrue(cached["partial"])
            self.assertFalse(cached["refreshing"])
            self.assertEqual(cached["issues"], previous["issues"])
            self.assertEqual(cached["fetchedAt"], previous["fetchedAt"])
        self.assertEqual(self.get.call_count, 6)
        clock.now += 3601
        with self.assertRaisesRegex(ScanError, "limited"):
            discovery.discover()

    def test_repeated_spam_bad_rows_and_partial_outages(self):
        def stream(path):
            if "language:Python" in parse_qs(urlsplit(path).query)["q"][0]:
                raise ScanError(429, "limited")
            return search(
                issue(), issue("owner/project"), issue(number=8), issue(number=9),
                issue("another/product"), issue("user/project"), issue("another/bad", state="closed"),
                issue("unsafe/project", html_url="https://invalid.example/"),
                issue("private/project", repository={"private": True}), issue("other/pr", pull_request={}),
                issue("claimed/project", assignees=[{"login": "owner"}]),
            )

        self.get.side_effect = stream
        result = self.client.get("/api/discover")
        self.assertEqual(result.status_code, 200)
        data = result.json()
        self.assertTrue(data["partial"])
        self.assertEqual([(i["repo"], i["number"]) for i in data["issues"]],
                         [(REPO, 7), (REPO, 8), ("another/product", 7), ("user/project", 7)])

    def test_rate_limit_never_fabricates_results_or_repeats_requests_during_backoff(self):
        clock = self.feed_clock()
        self.get.side_effect = ScanError(429, "limited")
        self.assertEqual(self.client.get("/api/discover").status_code, 429)
        self.get.side_effect = None
        self.get.return_value = search()
        self.assertEqual(self.client.get("/api/discover").status_code, 429)
        self.assertEqual(self.get.call_count, 3)
        clock.now += 60
        data = self.client.get("/api/discover").json()
        self.assertEqual(self.get.call_count, 6)
        self.assertFalse(data["partial"])
        self.assertEqual(data["issues"], [])

    def test_upstream_retry_after_wins_over_default_backoff_even_for_explicit_refresh(self):
        clock = self.feed_clock()
        self.get.side_effect = ScanError(429, "limited", retry_after=9)
        response = self.client.get("/api/discover")
        self.assertEqual(response.headers["retry-after"], "9")
        clock.now += 8
        self.assertEqual(self.client.get("/api/discover?refresh=1").headers["retry-after"], "1")
        self.assertEqual(self.get.call_count, 3)
        clock.now += 1
        self.get.side_effect = None
        self.get.return_value = search(issue())
        self.assertEqual(self.client.get("/api/discover?refresh=1").status_code, 200)
        self.assertEqual(self.get.call_count, 6)

    def test_invalid_parameters_never_reach_github(self):
        for suffix in (
            "discover?language=Python%20repo:x/y", "discover?language=Go&language=Go",
            "discover?refresh=other", "discover?refresh=1&refresh=0",
            "discover?order=1", "repository?repo=a/..", "repository?repo=a/b&repo=a/b",
            "issue-status?repo=example/project", "issue-status?repo=a/b&number=-1",
            "issue-status?repo=a/b&number=3&page=0", "issue-status?repo=a/b&number=3&page=1001",
            "issue-status?repo=a/b&number=3&page=1&page=2",
        ):
            with self.subTest(suffix=suffix):
                self.assertEqual(self.client.get("/api/" + suffix).status_code, 400)
        self.get.assert_not_called()

    def test_public_repository_projection_and_cache(self):
        row = {
            "private": False, "full_name": REPO, "html_url": "https://untrusted.invalid",
            "stargazers_count": 452, "forks_count": 9, "open_issues_count": 12,
            "updated_at": DATE, "description": None, "language": "Rust", "license": {"spdx_id": "MIT"},
            "topics": ["demo"], "archived": False, "default_branch": "main",
        }
        self.get.return_value = row, False
        data = self.client.get("/api/repository?repo=owner/project").json()
        self.assertEqual(data, {
            "repo": REPO, "url": "https://github.com/" + REPO, "stars": 452, "forks": 9, "openIssues": 12,
            "description": "", "language": "Rust", "license": "MIT", "topics": ["demo"], "updatedAt": DATE,
            "archived": False, "defaultBranch": "main",
        })
        self.assertEqual(discovery.repository(REPO), data)
        self.get.assert_called_once()
        for fields in ({"private": True}, {"full_name": "other/repo"}, {"forks_count": False}):
            discovery._repository.cache_clear()
            self.get.return_value = {**row, **fields}, False
            with self.assertRaises(ScanError):
                discovery.repository(REPO)

    def test_closed_issue_with_original_comments_and_milestones(self):
        long_text = "全文" * 11000
        row = issue(body=long_text, comments=1, state="closed", state_reason="completed",
                    assignees=[{"login": "owner"}])
        other = {"number": 13, "state": "closed", "title": "Document defaults",
                 "pull_request": {"merged_at": DATE}, "html_url": f"https://github.com/{REPO}/pull/13"}
        events = [
            event("closed", 10), event("cross-referenced", 9, source={"issue": other}),
            event("commented", 8, author_association="MEMBER", body="原始评论\n* 复现命令", html_url=ISSUE + "#issuecomment-19"),
            event("assigned", 7, assignee={"login": "owner"}), event("labeled", 6, label={"name": "bug"}),
        ]
        self.get.side_effect = [(row, False), (events, False)]
        with patch("backend.discovery.time.monotonic", return_value=700):
            data = discovery.issue_status(REPO, 7)
            self.assertEqual(data, discovery.issue_status(REPO.lower(), "7", "1"))
        self.assertEqual(self.get.call_count, 2)
        self.assertEqual(data["author"], "contributor")
        self.assertEqual((data["state"], data["stateReason"]), ("closed", "completed"))
        self.assertEqual(data["assignees"], ["owner"])
        self.assertEqual(data["body"], long_text)
        self.assertFalse(data["partial"])
        self.assertFalse(data["hasNext"])
        rows = data["events"]
        self.assertEqual([r["kind"] for r in rows], ["labeled", "assigned", "commented", "cross-referenced", "closed"])
        self.assertEqual(rows[3]["pull"], {"number": 13, "url": other["html_url"],
                                          "title": other["title"], "state": "merged"})
        self.assertNotIn("pull", rows[2])
        self.assertIn("@owner", rows[1]["body"])
        self.assertEqual(rows[2]["association"], "MEMBER")
        self.assertEqual(rows[2]["url"], ISSUE + "#issuecomment-19")
        self.assertEqual(rows[2]["body"], "原始评论\n* 复现命令")
        self.assertIn("PR #13", rows[3]["body"])
        self.assertIn("已合并", rows[3]["body"])
        self.assertEqual(rows[3]["url"], other["html_url"])

    def test_bounded_timeline_pagination_and_malformed_links(self):
        events = [
            event("commented", body="ok", html_url="https://other.example/"),
            event("cross-referenced", source={"issue": {"html_url": "https://other.example/foo"}}),
            event("assigned"), event("renamed", rename={"from": "one", "to": "two"}),
        ]
        self.get.side_effect = [(issue(), False), (events, True)]
        response = self.client.get("/api/issue-status?repo=owner/project&number=7&page=2")
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertTrue(data["partial"])
        self.assertTrue(data["hasNext"])
        self.assertEqual(data["page"], 2)
        self.assertEqual(self.get.call_args.args[0], "/repos/owner/project/issues/7/timeline?per_page=50&page=2")
        self.assertEqual(data["events"][0]["url"], "")
        self.assertIn("two", data["events"][1]["body"])
        self.assertNotIn("other.example", response.text)

    def test_unavailable_history_does_not_hide_issue_or_imply_no_comments(self):
        self.get.side_effect = [(issue(comments=1), False), ScanError(429, "limited")]
        data = discovery.issue_status(REPO, 7)
        self.assertTrue(data["partial"])
        self.assertEqual(data["title"], "Improve the guide")
        self.assertFalse(data["events"])
        self.assertFalse(data["hasNext"])

    def test_wrong_issue_rejected_before_timeline(self):
        for row in (issue(number=8), issue(repo="wrong/repo"), issue(pull_request={}),
                    issue(html_url="https://invalid.example/")):
            with self.subTest(url=row["html_url"]):
                self.get.return_value = row, False
                with self.assertRaises(ScanError) as error:
                    discovery.issue_status(REPO, 7)
                self.assertEqual(error.exception.status, 409)
        self.assertEqual(self.get.call_count, 4)
