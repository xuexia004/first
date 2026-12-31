"""Exercise the investigation API offline, including untrusted request bodies."""

import base64
import http.client
import json
import threading
import unittest
from unittest.mock import patch
from urllib.parse import urlencode

import server


REPO = "demo/tool"
META = {"private": False, "full_name": REPO, "default_branch": "release/v2"}
SHA = "a" * 40
TREE_SHA = "b" * 40
COMMITS = [{"sha": SHA, "commit": {"tree": {"sha": TREE_SHA}}}]


class InvestigationTests(unittest.TestCase):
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

    def request(self, path, body=None, content_type="application/json"):
        client = http.client.HTTPConnection(*self.httpd.server_address, timeout=3)
        try:
            client.request("GET" if body is None else "POST", path, body, {"Content-Type": content_type})
            response = client.getresponse()
            return response.status, json.loads(response.read())
        finally:
            client.close()

    def test_branch_lookup_requires_a_matching_fork_tip_and_base(self):
        url = "/api/branch-pr?repo=demo/tool&fork=ada&branch=fix/one&base=main"
        fork = {"full_name": "ada/tool", "private": False, "parent": {"full_name": REPO}}
        pr = {"head": {"repo": fork, "ref": "fix/one", "sha": SHA}, "number": 23,
              "base": {"repo": {"full_name": REPO}, "ref": "main"}, "state": "open"}
        tip = {"name": "fix/one", "commit": {"sha": SHA}}
        with patch.object(server.GitHub, "get") as get:
            self.assertEqual(self.request(url.replace("fix/one", "../wrong"))[0], 400)
            get.assert_not_called()
            for rows, status in [([pr], 200), ([], 200), ([pr, pr], 409),
                                 ([pr | {"head": pr["head"] | {"sha": TREE_SHA}}], 409)]:
                get.side_effect = [({"full_name": REPO, "private": False}, False), (fork, False),
                                   (tip, False), (rows, False)]
                code, data = self.request(url)
                self.assertEqual(code, status)
                if status == 200:
                    self.assertEqual(data, {"sha": SHA, "number": 23 if rows else None})
            get.side_effect = [({"full_name": REPO, "private": False}, False),
                               (fork | {"parent": None}, False)]
            self.assertEqual(self.request(url)[0], 409)

    def test_context_honors_the_selected_revision(self):
        url = "/api/context?repo=demo/tool&number=42&ref="
        with patch.object(server.GitHub, "get") as get:
            self.assertEqual(self.request(url + "HEAD")[0], 400)
            get.assert_not_called()
            pages = (META, {"title": "Logging", "body": ""}, COMMITS, {"tree": [], "truncated": False})
            get.side_effect = [(page, False) for page in pages]
            self.assertEqual(self.request(url + SHA)[0], 200)
            self.assertIn("sha=" + SHA, get.call_args_list[2].args[0])
            get.side_effect = [(page, False) for page in pages[:3]]
            self.assertEqual(self.request(url + "d" * 40)[0], 409)

    def test_readme_only_beats_a_source_path_mentioned_for_context(self):
        paths = ["src/cli.py", "README.md", "examples/README.rst"]
        tree = {"truncated": False, "tree": [{"type": "blob", "path": x} for x in paths]}
        issue = {"title": "Document the CLI", "body": "README-only change. Check src/cli.py for context."}
        result = server.investigation.rank_paths(tree, issue)
        self.assertEqual(result["paths"][0], "README.md")
        issue["body"] = "Fix src/cli.py as described in the README."
        self.assertEqual(server.investigation.rank_paths(tree, issue)["paths"][0], "src/cli.py")

    def test_context_uses_commit_not_tree_sha_and_prioritises_code_and_tests(self):
        tree = {
            "truncated": True,
            "tree": [
                {"type": "blob", "path": "README.md"},
                {"type": "tree", "path": "src"},
                {"type": "blob", "path": "src/session.py"},
                {"type": "blob", "path": "tests/test_session.py"},
                {"type": "blob", "path": "CONTRIBUTING.md"},
                {"type": "blob", "path": "link.py", "mode": "120000"},
                {"type": "blob", "path": "huge.py", "size": 150000},
            ],
        }
        issue = {"title": "Session does not expire", "body": "Check src/session.py."}
        pages = [(entry, False) for entry in (META, issue, COMMITS, tree)]
        with patch.object(server.GitHub, "get", side_effect=pages) as get:
            status, response = self.request("/api/context?repo=demo/tool&number=42")
        self.assertEqual(status, 200)
        self.assertEqual(response["ref"], SHA)
        self.assertEqual(response["branch"], "release/v2")
        self.assertTrue(response["truncated"])
        self.assertEqual(response["guide"], "CONTRIBUTING.md")
        self.assertEqual(response["paths"][:2], ["src/session.py", "tests/test_session.py"])
        self.assertEqual(len(response["paths"]), 4)
        self.assertIn("sha=release%2Fv2", get.call_args_list[2].args[0])
        self.assertIn(TREE_SHA, get.call_args.args[0])

    def test_empty_tree_and_rate_limit_are_distinct(self):
        pages = [(entry, False) for entry in (META, {"title": "docs"}, COMMITS, {"truncated": False, "tree": []})]
        with patch.object(server.GitHub, "get", side_effect=pages):
            status, response = self.request("/api/context?repo=demo/tool&number=42")
            self.assertEqual(status, 200)
            self.assertEqual(response["paths"], [])
            self.assertIsNone(response["guide"])
        for code in (429, 504):
            with patch.object(server.GitHub, "get", side_effect=server.ScanError(code, "请求失败")):
                self.assertEqual(self.request("/api/context?repo=demo/tool&number=42"), (code, {"error": "请求失败"}))

    def test_file_encoded_and_pinned_to_sha(self):
        path = "src/测试 #1.py"
        raw = "print('ok')\n".encode()
        data = {"path": path, "type": "file", "size": len(raw), "encoding": "base64",
                "content": base64.encodebytes(raw).decode()}
        query = urlencode({"repo": REPO, "ref": SHA, "path": path})
        with patch.object(server.GitHub, "get", side_effect=[(META, False), (data, False)]) as get:
            status, response = self.request("/api/file?" + query)
        self.assertEqual(status, 200)
        encoded = "src/%E6%B5%8B%E8%AF%95%20%231.py"
        self.assertEqual(get.call_args.args[0], f"/repos/demo/tool/contents/{encoded}?ref={SHA}")
        self.assertEqual(response["content"], raw.decode())
        self.assertEqual(response["url"], f"https://github.com/demo/tool/blob/{SHA}/{encoded}")

    def test_rejects_binary_large_and_invalid_files(self):
        for body, expected in [(b"\x00abc", 415), (b"\xff", 415), (b"a" * 102401, 413)]:
            data = {"path": "file", "type": "file", "size": len(body), "encoding": "base64",
                    "content": base64.b64encode(body).decode()}
            with patch.object(server.GitHub, "get", side_effect=[(META, False), (data, False)]):
                result = self.request(f"/api/file?repo=demo/tool&ref={SHA}&path=file")
            self.assertEqual(result[0], expected)
            self.assertIn("error", result[1])

    def test_invalid_queries_never_reach_github(self):
        with patch.object(server.GitHub, "get") as get:
            for query in (
                "pr?repo=/tmp/file&number=1", "pr?repo=demo/tool&number=1&number=3",
                "context?repo=demo/tool&number=-3", "context?repo=demo/tool&number=1/../../",
                "file?repo=demo/tool&ref=main&path=x",
                f"file?repo=demo/tool&ref={SHA}&path=%2E%2E/file",
                f"file?repo=demo/tool&ref={SHA}&path=/etc/passwd",
                f"file?repo=demo/tool&ref={SHA}&path=..%5Cx",
            ):
                with self.subTest(query=query):
                    self.assertEqual(self.request("/api/" + query)[0], 400)
            get.assert_not_called()

    def test_rejects_nonpublic_repository_before_fetching_contents(self):
        with patch.object(server.GitHub, "get", return_value=({**META, "private": True}, False)) as get:
            self.assertEqual(self.request(f"/api/file?repo=demo/tool&ref={SHA}&path=file")[0], 404)
            get.assert_called_once()

    def test_pull_request_status_and_comment_counts(self):
        for state, draft, merged, expected in [
            ("open", False, False, "open"), ("open", True, False, "draft"),
            ("closed", True, False, "closed"), ("closed", False, True, "merged"),
        ]:
            pr = {"number": 2, "state": state, "draft": draft, "merged": merged, "comments": 4,
                  "review_comments": 3, "title": "Fix", "updated_at": "2026-01-03T00:00:00Z"}
            with patch.object(server.GitHub, "get", side_effect=[(META, False), (pr, False), ([], False)]):
                status, data = self.request("/api/pr?repo=demo/tool&number=2")
            self.assertEqual(status, 200)
            self.assertEqual(data["reviews"], [])
            self.assertEqual(data["state"], expected)
            self.assertEqual(data["comments"], 7)
            self.assertEqual(data["url"], "https://github.com/demo/tool/pull/2")

    def test_human_and_bot_reviews_are_separate_and_paginated(self):
        human = dict(id=1, user={"login": "ann", "type": "User"}, state="CHANGES_REQUESTED",
                     submitted_at="2026-01-01T04:03:00Z", body="Fix")
        bot = dict(human, id=2, user={"login": "test[bot]"}, state="COMMENTED",
                   body="<!-- hidden -->\n### Approval **recommended**\n<details>Context</details>",
                   submitted_at="2026-01-02T04:03:00Z")
        final = dict(human, id=3, state="APPROVED", body=None, submitted_at="2026-01-03T04:03:00Z")
        client = server.GitHub()
        with patch.object(client, "get", side_effect=[([human, bot], True), ([final], False)]):
            rows = server.investigation.recent_reviews(client, REPO, 2)
        self.assertEqual([r["id"] for r in rows], [3, 2])
        self.assertEqual([r["bot"] for r in rows], [False, True])
        self.assertEqual(rows[1]["state"], "COMMENTED")
        self.assertEqual(rows[1]["excerpt"], "Approval recommended")
        with patch.object(client, "get", side_effect=[([human], True), server.ScanError(429, "limit")]):
            self.assertIsNone(server.investigation.recent_reviews(client, REPO, 2))

    def test_issue_and_pr_discussions_are_distinct_and_include_all_submitted_reviews(self):
        when = "2026-03-03T12:00:00Z"
        def get(path):
            if path == "/repos/demo/tool":
                return META, False
            if path == "/repos/demo/tool/pulls/2":
                return dict(number=2, state="closed", merged=False, title="PR", updated_at=when,
                            comments=1, review_comments=2), False
            pages = {
                "/repos/demo/tool/issues/1/comments": [dict(id=1, body="On the Issue")],
                "/repos/demo/tool/issues/2/comments": [dict(id=2, body="Landed on main", author_association="OWNER")],
                "/repos/demo/tool/pulls/2/reviews": [
                    dict(id=1, state="CHANGES_REQUESTED", submitted_at=when, body="Fix this"),
                    dict(id=2, state="APPROVED", submitted_at=when, body=None),
                    dict(id=3, state="PENDING", body="private"),
                    dict(id=4, state="COMMENTED", submitted_at=when, body="<!--hidden-->OK", user={"type": "Bot"}),
                ],
                "/repos/demo/tool/pulls/2/comments": [
                    dict(id=5, body="Bug", path="a.py", original_line=8, line=None),
                    dict(id=6, body="Fixed", path="a.py", line=9, in_reply_to_id=5, pull_request_review_id=2),
                ],
            }
            values = pages[path.removesuffix("?per_page=100&page=1")]
            return [dict(created_at=when, user={"login": "x"}, html_url="javascript:bad") | v for v in values], False

        with patch.object(server.GitHub, "get", side_effect=get):
            code, payload = self.request("/api/pr?repo=demo/tool&number=2&issue=1")
            self.assertEqual(code, 200)
            self.assertEqual(payload["state"], "closed")
            self.assertEqual(payload["comments"], 3)
            parts = payload["feedback"]["parts"]
            self.assertNotIn("javascript:", str(parts))
            self.assertEqual(parts["issue"]["items"][0]["body"], "On the Issue")
            self.assertEqual(parts["reply"]["items"][0]["association"], "OWNER")
            self.assertEqual([r["id"] for r in parts["review"]["items"]], [1, 2, 4])
            self.assertTrue(parts["review"]["items"][-1]["bot"])
            self.assertEqual(parts["review"]["items"][-1]["body"], "OK")
            first, child = parts["inline"]["items"]
            self.assertEqual((first["originalLine"], child["parent"], child["reviewId"]), (8, 5, 2))

    def test_partial_feedback_and_long_threads(self):
        first = "/repos/demo/tool/issues/1/comments?per_page=100&page="
        def page(n):
            return [dict(id=n, created_at="2026-03-03T12:00:00Z", body="x" * 13000)], n < 3
        client = server.GitHub()
        client.last_pages[first + "1"] = 3
        with patch.object(client, "get", side_effect=[page(1), page(3)]) as get:
            data = server.investigation.feedback_page(client, REPO, 1, "issue", 1)
        self.assertEqual([m["id"] for m in data["items"]], [1, 3])
        self.assertTrue(data["more"] and data["items"][0]["truncated"])
        self.assertEqual(get.call_args.args[0], first + "3")
        with patch.object(server.GitHub, "get", side_effect=[(META, False), page(2)]) as get:
            code, data = self.request("/api/feedback?repo=demo/tool&number=1&source=issue&page=2")
        self.assertEqual(code, 200)
        self.assertEqual(get.call_args.args[0], first + "2")
        self.assertEqual(data["items"][0]["id"], 2)
        def lookup(path):
            if path == "/repos/demo/tool":
                return META, False
            if path.endswith("/pulls/2"):
                return dict(number=2, state="open", comments=0, review_comments=0, title="PR",
                            updated_at="2026-03-03T12:00:00Z"), False
            if "/reviews?" in path:
                raise server.ScanError(429, "limit")
            return [], False
        with patch.object(server.GitHub, "get", side_effect=lookup) as get:
            code, data = self.request("/api/pr?repo=demo/tool&number=2&issue=1")
            self.assertEqual(get.call_count, 4)
        self.assertEqual(code, 200)
        self.assertIsNone(data["feedback"]["parts"]["review"])
        self.assertEqual(data["feedback"]["parts"]["inline"]["items"], [])

    def test_untrusted_feedback_parameters_are_rejected_before_fetch(self):
        with patch.object(server.GitHub, "get") as get:
            for query in ["pr?repo=demo/tool&number=2&issue=2", "pr?repo=demo/tool&number=2&issue=-1",
                          "pr?repo=demo/tool&number=2&issue=1&issue=3",
                          "feedback?repo=demo/tool&number=1&source=../files&page=1",
                          "feedback?repo=demo/tool&number=1&source=inline&page=0"]:
                self.assertEqual(self.request("/api/" + query)[0], 400)
            get.assert_not_called()

    def test_post_validation_and_lab_dispatch(self):
        with patch("lab.run_lab", return_value={"ok": True}) as run:
            self.assertEqual(self.request("/api/lab", b"{}", "text/plain")[0], 415)
            self.assertEqual(self.request("/api/lab", b"[]")[0], 400)
            self.assertEqual(self.request("/api/lab", b"{")[0], 400)
            # Reject oversized Content-Length before reading any bytes. Sending the
            # body races the server closing a socket with unread data on Windows.
            client = http.client.HTTPConnection(*self.httpd.server_address, timeout=3)
            try:
                client.request("POST", "/api/lab", headers={
                    "Content-Type": "application/json", "Content-Length": str(300 * 1024 + 1),
                })
                self.assertEqual(client.getresponse().status, 413)
            finally:
                client.close()
            run.assert_not_called()
            self.assertEqual(self.request("/api/lab", b'{"op":"check"}'), (200, {"ok": True}))
            run.assert_called_once_with({"op": "check"})
            run.side_effect = ValueError("无效修改")
            self.assertEqual(self.request("/api/lab", b"{}"), (400, {"error": "无效修改"}))

    def test_assistant_routes_without_model_calls(self):
        with patch("assistant_local.capabilities", return_value={"model": ""}):
            self.assertEqual(self.request("/api/assistant"), (200, {"model": ""}))
        with patch("assistant_local.propose", side_effect=ValueError("模型未配置")) as propose:
            self.assertEqual(self.request("/api/assistant", b"{}"), (400, {"error": "模型未配置"}))
            propose.assert_called_once_with({})


if __name__ == "__main__":
    unittest.main()
