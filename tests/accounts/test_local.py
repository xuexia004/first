"""Loopback authentication, restart persistence and public dashboard boundaries."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient

from backend.app import create_app
from backend.bulletins import Bulletins, TTL
from backend.discovery import _repositories
from backend.local_accounts import _windows_protect, github_credentials

ORIGIN = "http://127.0.0.1:3000"
REGISTER = "/api/auth/local/register"
LOGIN = "/api/auth/local/login"


class LocalWorkspace(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {
            "APP_ORIGIN": ORIGIN, "DATABASE_URL": "", "GITHUB_CLIENT_ID": "", "GITHUB_CLIENT_SECRET": "",
            "GITHUB_APP_SETUP_DIR": "", "CONTRIBLENS_TRUSTED_PROXY": "", "CONTRIBLENS_HTTPS_EDGE": "",
        }))
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def client(self, local=True):
        app = create_app(self.root if local else None)
        if app.state.account_engine is not None:
            self.addCleanup(app.state.account_engine.dispose)
        return self.enterContext(TestClient(app, base_url=ORIGIN, client=("127.0.0.1", 4231),
                                            headers={"Origin": ORIGIN}))

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_windows_oauth_configuration(self):
        values = {"origin": ORIGIN, "client_id": "test-client", "client_secret": "fixture-only"}
        path = self.root / "github-client.dpapi"
        path.write_bytes(_windows_protect(json.dumps(values).encode()))
        self.assertNotIn(b"fixture-only", path.read_bytes())
        self.assertIsNone(github_credentials(self.root, "http://127.0.0.1:3001"))
        self.assertEqual(github_credentials(self.root, ORIGIN), ("test-client", "fixture-only"))
        client = self.client()
        self.assertTrue(client.get("/api/session").json()["configured"])
        redirect = client.get("/api/auth/github", follow_redirects=False)
        params = parse_qs(urlsplit(redirect.headers["location"]).query)
        self.assertEqual(params["client_id"], ["test-client"])
        self.assertNotIn("fixture-only", redirect.headers["location"])

    def test_two_local_chats_can_run_beside_a_checklist_but_not_a_third(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier, Event
        import server

        client = self.client()
        ready = Barrier(3, timeout=10)
        release = Event()

        def answer(data):
            ready.wait()
            release.wait(10)
            return {"text": "done"}

        with patch("assistant_local.chat", side_effect=answer), server.MODEL_SLOT, ThreadPoolExecutor(2) as pool:
            tasks = [pool.submit(client.post, "/api/agent", json={}) for _ in range(2)]
            try:
                ready.wait()
                self.assertEqual(client.post("/api/agent", json={}).status_code, 429)
            finally:
                release.set()
            self.assertEqual([t.result().status_code for t in tasks], [200, 200])

    def test_issue_chat_pages_are_independent_and_cannot_be_note_keys(self):
        client = self.client()
        client.post(REGISTER, json={"username": "ThreadTester", "password": "sample-passphrase"})
        headers = {"X-CSRF-Token": client.get("/api/session").json()["csrf"]}
        root = "owner/project#13"
        thread = root + "~" + "a" * 24

        def put(key, context, kind="conversation"):
            turns = [dict(q="question", answer="answer", mode="api", context=context)]
            change = dict(key=key, kind=kind, version=0, value=dict(turns=turns) if kind == "conversation" else None)
            return client.put("/api/sync", headers=headers, json=change).status_code

        for key, context in [(root, root), (thread, thread), (thread + ":p1", thread), (root + ":p1", root),
                             ("overview:p1", "overview")]:
            self.assertEqual(put(key, context), 200)
        self.assertEqual(put(thread, thread, "note"), 422)
        for key in [thread + ":p2", thread + ":p0", thread + ":p10000", root + "~oops", thread.upper()]:
            self.assertEqual(put(key, root), 422)
        rows = client.get("/api/sync", headers=headers).json()["records"]
        self.assertEqual(len([r for r in rows if r["kind"] == "conversation"]), 5)

    def test_restart_login_conflicts_and_isolation(self):
        user = {"username": "Alice", "password": "sample-passphrase"}
        a = self.client()
        self.assertTrue(a.get("/api/session").json()["local"])
        response = a.post(REGISTER, json=user)
        self.assertEqual(response.status_code, 201)
        self.assertIn("HttpOnly", response.headers["set-cookie"])
        session = a.get("/api/session").json()
        self.assertTrue(session["user"]["id"].startswith("local-"))
        headers = {"X-CSRF-Token": session["csrf"]}
        change = dict(kind="profile", key="preferences", version=0, value={"skills": ["Python"]})
        self.assertEqual(a.put("/api/sync", json=change).status_code, 403)
        self.assertEqual(a.put("/api/sync", json=change, headers=headers).status_code, 200)
        self.assertEqual(a.put("/api/sync", json=change, headers=headers).status_code, 409)
        self.assertEqual(a.post("/api/logout", headers=headers, json={}).status_code, 200)
        self.assertEqual(a.get("/api/sync", headers=headers).status_code, 401)
        a.app.state.account_engine.dispose()
        b = self.client()
        self.assertEqual(b.post(REGISTER, json=user | {"username": "alice"}).status_code, 409)
        self.assertEqual(b.post(LOGIN, json=user | {"password": "wrong password"}).status_code, 401)
        self.assertEqual(b.post(LOGIN, json=user).status_code, 200)
        auth = b.get("/api/session").json()
        self.assertEqual(auth["user"], session["user"])
        snap = b.get("/api/sync", headers={"X-CSRF-Token": auth["csrf"]})
        self.assertEqual(snap.json()["records"], [change | {"version": 1}])
        self.assertEqual(b.post(REGISTER, json=user | {"username": "小明"}).status_code, 201)
        token = b.get("/api/session").json()["csrf"]
        self.assertEqual(b.get("/api/sync", headers={"X-CSRF-Token": token}).json()["records"], [])
        self.assertNotIn(user["password"].encode(), (self.root / "workspace.sqlite3").read_bytes())

    def test_local_oauth_uses_the_loopback_callback_and_keeps_accounts_separate(self):
        with patch.dict(os.environ, GITHUB_CLIENT_ID="fixture", GITHUB_CLIENT_SECRET="fixture"):
            c = self.client()
        self.assertEqual(c.post(REGISTER, json={"username": "alice", "password": "test passphrase"}).status_code, 201)
        first = c.get("/api/session").json()["user"]["id"]
        response = c.get("/api/auth/github", follow_redirects=False)
        self.assertEqual(response.status_code, 302)
        params = parse_qs(urlsplit(response.headers["location"]).query)
        self.assertEqual(params["redirect_uri"], [ORIGIN + "/api/auth/github/callback"])
        with patch("backend.accounts.GitHub.identity", return_value=(123, "alice")) as exchange:
            result = c.get("/api/auth/github/callback", params={"code": "test", "state": params["state"][0]},
                           follow_redirects=False)
        exchange.assert_called_once()
        self.assertEqual(result.headers["location"], "/")
        self.assertTrue(first.startswith("local-"))
        self.assertEqual(c.get("/api/session").json()["user"], {"id": "123", "login": "alice"})

    def test_loopback_and_input_boundaries(self):
        c = self.client()
        self.assertEqual(c.post(LOGIN, headers={"Origin": "https://other.example"}, json={}).status_code, 403)
        self.assertEqual(c.post(REGISTER, json=dict(username="user", password="short")).status_code, 400)
        self.assertEqual(c.post(LOGIN, json={"username": "user", "password": "x"*5000}).status_code, 413)
        self.assertFalse(self.client(local=False).get("/api/session").json().get("local"))

    def test_repository_search(self):
        _repositories.cache_clear()
        self.addCleanup(_repositories.cache_clear)
        repo = dict(full_name="sample/project", archived=False, private=False, language="Python",
                    stargazers_count=2500, forks_count=30, pushed_at="2026-01-01T00:00:00Z")
        client = self.client()
        data = {"items": [repo, repo | {"private": True}], "total_count": 2, "incomplete_results": False}
        with patch("backend.discovery.GitHub.get", return_value=(data, True)) as get:
            for args in ["topic=invalid%20value", "page=84", "stars=-1", "q=a&q=b"]:
                self.assertEqual(client.get("/api/repositories?" + args).status_code, 400)
            self.assertFalse(get.called)
            res = client.get("/api/repositories?q=agent&language=Python&stars=1000&topic=llm&sort=stars&page=2")
            self.assertEqual([r["repo"] for r in res.json()["items"]], ["sample/project"])
            self.assertTrue(res.json()["more"] and res.json()["partial"])
            query = parse_qs(urlsplit(get.call_args.args[0]).query)
            self.assertEqual(query["page"], ["2"])
            self.assertEqual(query["sort"], ["stars"])
            self.assertEqual(query["q"][0], "agent is:public archived:false language:Python topic:llm stars:>=1000")

    def test_feed_disk_cache_and_outage(self):
        def sample(name, url):
            return {"at": time.time(), "items": [{"source": name, "title": "Article", "url": url,
                                                   "published": datetime.fromtimestamp(time.time() - 1, timezone.utc).isoformat()}]}
        with patch("backend.bulletins._fetch", side_effect=sample):
            initial = Bulletins(self.root).read("open")
        self.assertEqual(len(initial["items"]), 2)
        with patch("backend.bulletins._fetch", side_effect=TimeoutError()) as fetch:
            self.assertEqual(Bulletins(self.root).read("open"), initial)
            fetch.assert_not_called()
            with patch("backend.bulletins.time.time", return_value=time.time() + TTL + 1):
                fallback = Bulletins(self.root).read("open")
            self.assertEqual(fallback["items"], initial["items"])
            self.assertEqual({s["state"] for s in fallback["sources"]}, {"cached"})
            self.assertEqual(Bulletins(self.root).read("ai")["items"], [])
