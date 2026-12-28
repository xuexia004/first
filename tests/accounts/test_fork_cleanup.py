"""Use GitHub-shaped fixtures and an isolated SQLite workspace. No real deletion."""
from copy import deepcopy
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from backend.app import create_app
from backend import fork_checks as gh
from backend import fork_cleanup as jobs
from backend.local_accounts import local_engine
from backend.models import User, Record

KEY = (44, "up/project#12", 23)
FORK = "alice/project"
URL = "https://github.com/up/project/pull/23"
BASE, HEAD = "a" * 40, "b" * 40
PAT = "github_pat_" + "fixture"
ORIGIN = "http://127.0.0.1:3000"


def connection(*nodes):
    return {"nodes": list(nodes), "totalCount": len(nodes)}


class Checks(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.engine = local_engine(self.root)
        self.addCleanup(self.engine.dispose)
        self.queue = jobs.Cleanup(self.engine)
        self.now = 2_000_000_000
        self.enterContext(patch("backend.fork_cleanup.time.time", side_effect=lambda: self.now))
        if os.name != "nt":
            self.enterContext(patch.object(jobs, "_windows_protect", side_effect=lambda b, **kwargs: b[::-1]))
        self.enterContext(patch.object(gh, "client", side_effect=self.client))
        with Session(self.engine) as db, db.begin():
            db.add(User(github_id=44, login="alice"))
            db.add(Record(owner_id=44, kind="note", key=KEY[1], version=1, size_bytes=100,
                          value={"issue": {"repo": "up/project", "number": 12},
                                 "work": {"pr": {"tracked": {"number": 23, "state": "merged"}}}}))
        self.fork = dict(id=65, full_name=FORK, owner=dict(id=44, type="User", login="alice"),
                         parent=dict(id=33, full_name="up/project"), fork=True, private=False, archived=False,
                         disabled=False, permissions={"admin": True}, default_branch="main",
                         pushed_at="2026-01-02T01:02:00Z", created_at="2026-01-02T01:00:00Z",
                         description=None, homepage=None, has_pages=False, has_issues=False,
                         has_discussions=False, open_issues_count=0)
        self.pr = dict(number=23, id=77, created_at="2026-01-02T01:03:00Z", user={"id": 44},
                       base=dict(repo=dict(id=33, full_name="up/project", private=False, default_branch="main"),
                                 ref="main", sha=BASE),
                       head=dict(repo=self.fork, ref="fix", sha=HEAD), state="open", merged=False, merged_at=None)
        self.other = []
        self.link = {"url": URL, "merged": False, "state": "OPEN"}
        self.refs = [dict(name="main", target=dict(oid=BASE), associatedPullRequests=connection()),
                     dict(name="fix", target=dict(oid=HEAD), associatedPullRequests=connection(self.link))]
        self.graph = dict(databaseId=65, refs=connection(*self.refs), tags=connection(), releases=connection(),
                          issues=connection(), pullRequests=connection())
        self.deletes = []
        self.timeout = False
        self.partial = False
        self.identity = 44
        self.action("register")

    def client(self, token=None):
        return httpx.Client(base_url="https://api.github.com", transport=httpx.MockTransport(self.route),
                            headers={"Authorization": "Bearer " + token} if token else {})

    def route(self, req):
        self.assertEqual(req.url.host, "api.github.com")
        path = req.url.path
        if req.method == "DELETE":
            self.assertEqual(req.headers["Authorization"], "Bearer " + PAT)
            self.deletes.append(path)
            if self.timeout:
                raise httpx.ReadTimeout("ambiguous")
            return httpx.Response(204)
        if path == "/graphql":
            self.assertEqual(json.loads(req.content)["variables"], {"owner": "alice", "name": "project"})
            result = {"data": {"repository": self.graph}}
            if self.partial:
                result["errors"] = [{"message": "partial"}]
            return httpx.Response(200, json=result)
        data = {
            "/user": {"id": self.identity},
            "/repos/up/project/pulls/23": self.pr,
            "/repos/up/project/pulls": [*self.other, self.pr],
            "/repos/alice/project": self.fork,
            "/repos/alice/project/branches": [{"name": "main", "commit": {"sha": BASE}},
                                              {"name": "fix", "commit": {"sha": HEAD}}],
        }
        return httpx.Response(200, json=data[path])

    def action(self, action):
        return self.queue.action(44, "alice", KEY[1], 23, action, FORK, PAT)

    def merge(self):
        self.pr.update(state="closed", merged=True, merged_at="2026-01-03T00:00:00Z", merge_commit_sha="c"*40)
        self.link.update(merged=True, state="MERGED")

    def tick(self):
        self.now += jobs.INTERVAL + 1
        self.queue.poll()
        return self.action("status")["status"]

    def test_only_after_two_independent_checks_and_once_across_restart(self):
        self.assertEqual(self.tick(), "registered")
        self.action("enable")
        self.assertNotIn(PAT.encode(), self.queue.read(KEY)["token"])
        self.assertNotIn(PAT, str(self.action("status")))
        self.assertEqual(self.tick(), "waiting")  # Ignore forged merged status in the note.
        self.merge()
        self.assertEqual(self.tick(), "confirm")
        self.queue = jobs.Cleanup(self.engine)
        self.queue.poll()
        self.assertEqual(self.deletes, [])
        self.assertEqual(self.tick(), "deleted")
        self.assertIsNone(self.queue.read(KEY)["token"])
        self.tick()
        self.assertEqual(self.deletes, ["/repos/alice/project"])

    def test_close_without_merge(self):
        self.action("enable")
        self.pr.update(state="closed")
        self.assertEqual(self.tick(), "kept")
        self.assertEqual(self.deletes, [])

    def test_unrelated_pr_on_default_branch_in_another_repository(self):
        self.action("enable")
        self.merge()
        self.refs[0]["associatedPullRequests"] = connection(dict(url="another", state="OPEN", merged=False))
        self.assertEqual(self.tick(), "kept")
        self.assertEqual(self.deletes, [])

    def test_deleted_branch_with_another_closed_unmerged_pr(self):
        self.action("enable")
        self.other.append(dict(deepcopy(self.pr), id=88, state="closed", number=15))
        self.merge()
        self.assertEqual(self.tick(), "kept")
        self.assertEqual(self.deletes, [])

    def test_changes_between_checks_block_deletion(self):
        self.action("enable")
        self.merge()
        self.assertEqual(self.tick(), "confirm")
        self.refs[0]["target"]["oid"] = "e"*40
        self.assertEqual(self.tick(), "kept")
        self.assertEqual(self.deletes, [])

    def test_extra_branches_and_repository_content_are_preserved(self):
        for field in ("issues", "releases", "tags", "pullRequests"):
            self.graph[field] = connection({})
            with self.assertRaises(gh.Preserve):
                self.action("enable")
            self.graph[field] = connection()
        self.graph["refs"] = connection(*self.refs, dict(name="private", target=dict(oid=BASE)))
        with self.assertRaises(gh.Preserve):
            self.action("enable")
        self.assertEqual(self.deletes, [])

    def test_head_change_identity_change_or_ambiguous_inspection(self):
        for obj, field, changed in [(self.fork, "id", 55), (self.fork, "fork", False),
                                    (self.fork["parent"], "id", 111), (self.pr["head"], "sha", BASE),
                                    (self.fork, "archived", True), (self.graph["refs"], "totalCount", 30)]:
            original = obj[field]
            obj[field] = changed
            with self.assertRaises(gh.Preserve):
                self.action("enable")
            obj[field] = original
        self.identity = 32
        with self.assertRaises(gh.Preserve):
            self.action("enable")
        self.assertEqual(self.deletes, [])

    def test_partial_results_reset_confirmation(self):
        self.action("enable")
        self.merge()
        self.assertEqual(self.tick(), "confirm")
        self.partial = True
        self.assertEqual(self.tick(), "retry")
        self.partial = False
        self.assertEqual(self.tick(), "confirm")
        self.assertEqual(self.deletes, [])

    def test_expired_credentials_pause_and_clear_token(self):
        self.action("enable")
        response = httpx.Response(401, request=httpx.Request("GET", "https://api.github.com/user"))
        with patch.object(gh, "inspect", side_effect=httpx.HTTPStatusError(
                "unauthorized", request=response.request, response=response)):
            self.assertEqual(self.tick(), "paused")
        self.assertIsNone(self.queue.read(KEY)["token"])
        self.assertEqual(self.deletes, [])

    def test_missing_history_does_not_count_as_no_other_pr(self):
        self.action("enable")
        self.merge()
        self.tick()
        route = self.route
        with patch.object(self, "route", side_effect=lambda req:
                          httpx.Response(200, json=[]) if req.url.path.endswith("/pulls") else route(req)):
            self.assertEqual(self.tick(), "kept")
        self.assertEqual(self.deletes, [])

    def test_pause_and_unlink_consume_authorization(self):
        self.action("enable")
        self.merge()
        self.tick()
        row = self.queue.read(KEY)
        self.action("pause")
        self.assertFalse(self.queue.change(KEY, row, "deleting", "deleting"))
        self.assertEqual(self.tick(), "paused")
        self.action("enable")
        with Session(self.engine) as db, db.begin():
            jobs.detach(db, 44, KEY[1], None)
        self.assertIsNone(self.queue.read(KEY)["token"])
        self.assertEqual(self.tick(), "paused")
        self.assertEqual(self.deletes, [])

    def test_never_retry_ambiguous_delete(self):
        self.action("enable")
        self.merge()
        self.timeout = True
        self.tick()
        self.assertEqual(self.tick(), "unknown")
        self.tick()
        self.assertEqual(self.deletes, ["/repos/alice/project"])

    def test_registration_ignores_old_forks_and_merged_prs(self):
        with self.client() as api:
            self.fork["created_at"] = "2025-01-01T00:00:00Z"
            with self.assertRaises(gh.Preserve):
                gh.register(api, "up/project", 23, 44, "alice")
            self.merge()
            with self.assertRaises(gh.Preserve):
                gh.register(api, "up/project", 23, 44, "alice")

    def test_local_api_rejects_guests_other_origins_and_bad_csrf(self):
        with patch.dict(os.environ, {"APP_ORIGIN": ORIGIN, "DATABASE_URL": "", "GITHUB_APP_SETUP_DIR": "",
                                     "GITHUB_CLIENT_ID": "", "GITHUB_CLIENT_SECRET": ""}):
            with TestClient(create_app(self.root), base_url=ORIGIN, client=("127.0.0.1", 9011)) as c:
                url = "/api/fork-cleanup"
                self.assertEqual(c.post(url, headers={"Origin": ORIGIN}, json={}).status_code, 401)
                self.assertEqual(c.post(url, headers={"Origin": "http://other.test"}, json={}).status_code, 403)
                c.post("/api/auth/local/register", headers={"Origin": ORIGIN},
                       json={"username": "alice", "password": "test passphrase"})
                self.assertEqual(c.post(url, headers={"Origin": ORIGIN}, json={}).status_code, 403)
                csrf = c.get("/api/session").json()["csrf"]
                self.assertEqual(c.post(url, headers={"Origin": ORIGIN, "X-CSRF-Token": csrf}, json={}).status_code, 403)
            with TestClient(create_app(), base_url=ORIGIN) as c:
                self.assertIn(c.post(url, json={}).status_code, (404, 405))
