"""Exercise the real routes and PostgreSQL with only GitHub HTTP responses substituted.

After migrating an isolated database, set TEST_DATABASE_URL to opt into the DB suite.
"""
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import os
import secrets
from threading import Barrier
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
from sqlalchemy import delete, func, select, update

from backend.accounts import CALLBACK, MAX_BODY, install_accounts
from backend.models import BrowserSession, LoginAttempt, Record, User
from backend.projection import Work

ORIGIN = "https://contriblens.example"
SESSION = "__Host-contriblens_session"
PKCE = "__Host-contriblens_oauth"
LOGIN = "/api/auth/github"
SYNC = "/api/sync"
SETTINGS = {
    "GITHUB_CLIENT_ID": "unit-test-client", "GITHUB_CLIENT_SECRET": "unit-test-secret",
    "APP_ORIGIN": ORIGIN, "DATABASE_URL": os.getenv("TEST_DATABASE_URL", ""),
}
PROFILE = {"kind": "profile", "key": "preferences", "version": 0, "value": {"skills": ["Python", "文档"]}}
ISSUE = {
    "repo": "Example/project", "number": 7, "title": "Test issue", "body": "Description",
    "labels": ["documentation"], "updatedAt": "2026-04-16T11:10:33Z",
    "comments": 3, "assignees": [], "prs": None, "discussion": None,
    "url": "https://github.com/Example/project/issues/7", "language": "Python",
}
NOTE = {"kind": "note", "key": "example/project#7", "version": 0, "value": {"issue": ISSUE, "saved": True}}
CONVERSATION = {"kind": "conversation", "key": "overview", "version": 0,
                "value": {"turns": [{"q": "What changed?", "answer": "No changes", "mode": "local"}]}}


def application(**overrides):
    app = FastAPI()
    with patch.dict(os.environ, {**SETTINGS, **overrides}):
        install_accounts(app)
    return app


class Guests(unittest.TestCase):
    def test_synced_warning_and_history_keep_local_run_private(self):
        memo = {"number": 72, "memo": "Review formatting"}
        data = {"evidenceAlert": "changed", "pr": {"memoHistory": [memo]}}
        self.assertEqual(Work.model_validate(data).model_dump(exclude_unset=True), data)
        for change in (
            {"previousRun": {"after": "local output"}},
            {"evidenceAlert": "unknown"},
            {"pr": {"memoHistory": [memo, memo]}},
            {"pr": {"memoHistory": [{**memo, "command": "private"}]}},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                Work.model_validate(change)

    def test_partial_config_never_requires_database(self):
        for missing in SETTINGS:
            with self.subTest(missing=missing):
                app = application(**{missing: ""})
                self.assertIsNone(app.state.account_engine)
                with TestClient(app, follow_redirects=False) as client:
                    self.assertEqual(client.get("/api/session").json(), {"configured": False, "user": None})
                    self.assertEqual(client.get(LOGIN).status_code, 503)
                    self.assertEqual(client.get(CALLBACK).headers["location"], "/?auth=error")
                    self.assertEqual(client.get(SYNC).status_code, 401)
                    self.assertEqual(client.put(SYNC, json=PROFILE).status_code, 401)

    def test_rejects_unsafe_origins_before_connecting(self):
        for origin in ["http://example.org", "https://example.org/", "https://x:y@host", ORIGIN + "#fragment"]:
            with self.subTest(origin=origin), self.assertRaises(ValueError):
                application(APP_ORIGIN=origin, DATABASE_URL="postgresql://localhost/no_connections")


@unittest.skipUnless(SETTINGS["DATABASE_URL"], "set TEST_DATABASE_URL to a migrated scratch database")
class Accounts(unittest.TestCase):
    def setUp(self):
        self.app = application()
        self.db = self.app.state.account_engine
        self.addCleanup(self.db.dispose)
        self.identities = {name: 2**60 + secrets.randbits(59) for name in ["alice", "bob"]}
        self.challenges = {}
        self.attempts = []
        self.hits = []
        self.app.state.github_http = httpx.MockTransport(self.github)
        self.addCleanup(self.purge)
        self.browser = self.device()

    def purge(self):
        with self.db.begin() as connection:
            connection.execute(delete(User).where(User.github_id.in_(self.identities.values())))
            connection.execute(delete(LoginAttempt).where(LoginAttempt.digest.in_(self.attempts)))

    def device(self):
        browser = TestClient(self.app, base_url=ORIGIN, follow_redirects=False)
        self.addCleanup(browser.close)
        return browser

    def github(self, request):
        self.hits.append(request.url.path)
        if request.method == "POST":
            self.assertEqual(str(request.url), "https://github.com/login/oauth/access_token")
            self.assertEqual(request.headers["accept"], "application/json")
            data = parse_qs(request.content.decode())
            self.assertEqual(data["redirect_uri"], [ORIGIN + CALLBACK])
            self.assertEqual(data["client_secret"], [SETTINGS["GITHUB_CLIENT_SECRET"]])
            verifier = data["code_verifier"][0]
            challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
            self.assertEqual(challenge, self.challenges[verifier])
            login = data["code"][0]
            if login == "denied":
                return httpx.Response(200, json={"error": "bad_verification_code"})
            return httpx.Response(200, json={"access_token": "ephemeral-" + login})
        self.assertEqual(str(request.url), "https://api.github.com/user")
        login = request.headers["authorization"].removeprefix("Bearer ephemeral-")
        return httpx.Response(200, json={"id": self.identities[login], "login": login})

    def start(self, client):
        result = client.get(LOGIN)
        self.assertEqual(result.status_code, 302)
        self.assertEqual(result.headers["cache-control"], "no-store")
        url = urlsplit(result.headers["location"])
        self.assertEqual((url.scheme, url.netloc, url.path), ("https", "github.com", "/login/oauth/authorize"))
        params = parse_qs(url.query)
        self.assertEqual(params.get("scope"), None)
        self.assertEqual(params["client_id"], [SETTINGS["GITHUB_CLIENT_ID"]])
        self.assertEqual(params["redirect_uri"], [ORIGIN + CALLBACK])
        self.assertEqual(params["code_challenge_method"], ["S256"])
        state = params["state"][0]
        verifier = client.cookies[PKCE]
        self.challenges[verifier] = params["code_challenge"][0]
        self.attempts.append(hashlib.sha256(f"{state}.{verifier}".encode()).hexdigest())
        return state

    def login(self, client, name="alice"):
        state = self.start(client)
        success = client.get(CALLBACK, params={"state": state, "code": name})
        self.assertEqual(success.headers["location"], "/")
        self.assertNotIn(PKCE, client.cookies)
        session = client.get("/api/session")
        self.assertEqual(session.headers["cache-control"], "no-store")
        self.assertEqual(session.json()["user"], {"id": str(self.identities[name]), "login": name})
        self.assertNotIn("ephemeral-", session.text)
        header = next(h for h in success.headers.get_list("set-cookie") if h.startswith(SESSION))
        for value in ["HttpOnly", "Secure", "SameSite=lax", "Path=/", "Max-Age=604800"]:
            self.assertIn(value, header)
        client.headers.update({"Origin": ORIGIN, "X-CSRF-Token": session.json()["csrf"]})

    def test_state_is_bound_to_browser_expires_and_is_single_use(self):
        a, b = self.browser, self.device()
        params = {"state": self.start(a), "code": "alice"}
        self.start(b)
        self.assertEqual(b.get(CALLBACK, params=params).headers["location"], "/?auth=error")
        self.assertFalse(self.hits)
        verifier = a.cookies[PKCE]
        self.assertEqual(a.get(CALLBACK, params=params).headers["location"], "/")
        b.headers["cookie"] = f"{PKCE}={verifier}"
        self.assertEqual(b.get(CALLBACK, params=params).headers["location"], "/?auth=error")
        self.assertEqual(self.hits, ["/login/oauth/access_token", "/user"])
        params["state"] = self.start(a)
        with self.db.begin() as db:
            db.execute(update(LoginAttempt).where(LoginAttempt.digest == self.attempts[-1]).values(expires_at=func.now()))
        self.assertEqual(a.get(CALLBACK, params=params).headers["location"], "/?auth=error")
        self.assertEqual(len(self.hits), 2)

    def test_exchange_failure_does_not_create_session_or_leak_parameters(self):
        params = {"state": self.start(self.browser), "code": "denied"}
        error = self.browser.get(CALLBACK, params=params)
        self.assertEqual(error.headers["location"], "/?auth=error")
        self.assertEqual(error.headers["referrer-policy"], "no-referrer")
        self.assertNotIn(SESSION, self.browser.cookies)
        self.assertEqual(self.browser.get("/api/session").json(), {"configured": True, "user": None})

    def test_expiry_logout_and_session_rotation(self):
        a, other = self.browser, self.device()
        self.login(a)
        original = a.cookies[SESSION]
        self.login(a, "bob")
        self.assertNotEqual(a.cookies[SESSION], original)
        other.headers["cookie"] = f"{SESSION}={original}"
        self.assertIsNone(other.get("/api/session").json()["user"])
        other.headers["cookie"] = f"{SESSION}={a.cookies[SESSION]}"
        self.assertEqual(a.post("/api/logout", json={}).status_code, 200)
        self.assertNotIn(SESSION, a.cookies)
        self.assertIsNone(other.get("/api/session").json()["user"])
        self.login(a)
        with self.db.begin() as db:
            db.execute(update(BrowserSession).where(
                BrowserSession.owner_id == self.identities["alice"]
            ).values(expires_at=func.now()))
        self.assertIsNone(a.get("/api/session").json()["user"])
        self.assertEqual(a.put(SYNC, json=PROFILE).status_code, 401)

    def test_csrf_and_origin_required_even_when_session_cookie_present(self):
        a = self.browser
        self.login(a)
        old = a.headers["x-csrf-token"]
        self.login(a, "bob")
        for bad_headers, status in [
            ({"Origin": "https://another.example"}, 403),
            ({"Origin": ""}, 403),
            ({"X-CSRF-Token": old}, 403),
            ({"Content-Type": "text/plain"}, 415),
        ]:
            self.assertEqual(a.put(SYNC, json=PROFILE, headers=bad_headers).status_code, status)
            self.assertEqual(a.post("/api/logout", json={}, headers=bad_headers).status_code, status)
        self.assertEqual(a.get(SYNC, headers={"X-CSRF-Token": old}).status_code, 403)
        self.assertEqual(a.get(SYNC).json(), {"records": []})

    def test_two_devices_same_uid_and_separate_owners(self):
        a, b = self.browser, self.device()
        self.login(a)
        self.login(b, "bob")
        for record in [PROFILE, NOTE, CONVERSATION]:
            self.assertEqual(a.put(SYNC, json=record).json(), {**record, "version": 1})
        self.assertEqual(b.get(SYNC, params={"owner_id": self.identities["alice"]}).json(), {"records": []})
        impersonation = {**PROFILE, "owner_id": self.identities["alice"]}
        self.assertEqual(b.put(SYNC, json=impersonation).status_code, 422)
        bob = {**PROFILE, "value": {"skills": ["TypeScript"]}}
        self.assertEqual(b.put(SYNC, json=bob).json(), {**bob, "version": 1})
        device = self.device()
        self.identities["renamed"] = self.identities["alice"]
        self.login(device, "renamed")
        self.assertEqual(a.get("/api/session").json()["user"]["login"], "renamed")
        self.assertCountEqual(device.get(SYNC).json()["records"],
                              [{**r, "version": 1} for r in [PROFILE, NOTE, CONVERSATION]])
        self.assertEqual(b.get(SYNC).json()["records"], [{**bob, "version": 1}])

    def test_unchanged_poll_is_private_and_deletions_invalidate_it(self):
        a, b = self.browser, self.device()
        self.login(a)
        self.login(b, "bob")
        initial = a.get(SYNC)
        validator = {"If-None-Match": initial.headers["etag"]}
        poll = a.get(SYNC, headers=validator)
        self.assertEqual((poll.status_code, poll.content), (304, b""))
        self.assertEqual(poll.headers["cache-control"], "no-store")
        self.assertEqual(b.get(SYNC, headers=validator).status_code, 200)
        self.assertEqual(a.get(SYNC, headers={**validator, "X-CSRF-Token": ""}).status_code, 403)
        a.put(SYNC, json=PROFILE)
        changed = a.get(SYNC, headers=validator)
        self.assertEqual(changed.status_code, 200)
        validator = {"If-None-Match": changed.headers["etag"]}
        self.assertEqual(a.get(SYNC, headers=validator).status_code, 304)
        a.put(SYNC, json={**PROFILE, "value": None, "version": 1})
        deleted = a.get(SYNC, headers=validator)
        self.assertEqual(deleted.status_code, 200)
        self.assertIsNone(deleted.json()["records"][0]["value"])

    def test_device_can_exclude_conversations_and_their_version_changes(self):
        a = self.browser
        self.login(a)
        a.put(SYNC, json=PROFILE)
        a.put(SYNC, json=NOTE)
        full = a.get(SYNC)
        private = {"X-Omit-Conversations": "1"}
        filtered = a.get(SYNC, headers={**private, "If-None-Match": full.headers["etag"]})
        self.assertEqual(filtered.status_code, 200)
        self.assertNotEqual(filtered.headers["etag"], full.headers["etag"])
        self.assertEqual(filtered.headers["vary"], "X-Omit-Conversations")
        validator = {"If-None-Match": filtered.headers["etag"]}
        self.assertEqual(a.put(SYNC, json=CONVERSATION).status_code, 200)
        self.assertEqual(a.get(SYNC, headers={**private, **validator}).status_code, 304)
        self.assertCountEqual(a.get(SYNC, headers=private).json()["records"],
                              [{**r, "version": 1} for r in [PROFILE, NOTE]])
        self.assertEqual(len(a.get(SYNC, headers=validator).json()["records"]), 3)
        a.put(SYNC, json={**CONVERSATION, "version": 1, "value": None})
        self.assertEqual(a.get(SYNC, headers={**private, **validator}).status_code, 304)
        self.assertEqual(len(a.get(SYNC, headers=private).json()["records"]), 2)

    def test_simultaneous_insert_conflict_and_tombstone(self):
        a, b = self.browser, self.device()
        self.login(a)
        self.login(b)
        barrier = Barrier(2)

        def write(client):
            barrier.wait(timeout=10)
            name = "left" if client is a else "right"
            return client.put(SYNC, json={**PROFILE, "value": {"skills": [name]}})

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = sorted(pool.map(write, (a, b)), key=lambda r: r.status_code)
        self.assertEqual([r.status_code for r in results], [200, 409])
        self.assertEqual(results[1].json(), {"current": results[0].json()})
        deleted = {**PROFILE, "value": None, "version": 2}
        self.assertEqual(a.put(SYNC, json={**deleted, "version": 1}).json(), deleted)
        self.assertEqual(b.put(SYNC, json={**PROFILE, "version": 1}).json(), {"current": deleted})
        self.assertEqual(b.get(SYNC).json(), {"records": [deleted]})
        self.assertEqual(b.put(SYNC, json={**PROFILE, "version": 2}).json(), {**PROFILE, "version": 3})

    def test_profile_upgrade_and_account_isolation(self):
        a, other, bob = self.browser, self.device(), self.device()
        self.login(a)
        self.login(other)
        self.login(bob, "bob")
        self.assertEqual(a.put(SYNC, json=PROFILE).status_code, 200)
        value = dict(skills=["Python", "Rust"], displayName="小雪", bio="编译器与测试",
                     experience="advanced", timeBudget="medium")
        record = {**PROFILE, "version": 1, "value": value}
        self.assertEqual(other.put(SYNC, json=record).status_code, 200)
        self.assertEqual(a.get(SYNC).json(), {"records": [{**record, "version": 2}]})
        self.assertEqual(bob.get(SYNC).json(), {"records": []})
        self.assertEqual(a.put(SYNC, json=record).status_code, 409)

    def test_private_invalid_and_untrusted_records_rejected_without_echo(self):
        a = self.browser
        self.login(a)
        private = "raw-private-token"
        for invalid in [
            {**PROFILE, "value": {"skills": ["x"] * 51}},
            {**PROFILE, "value": {"skills": ["n\x00ul"]}},
            {**PROFILE, "version": False},
            *[{**PROFILE, "value": {"skills": [], **details}} for details in [
                {"displayName": "a" * 41}, {"bio": "a" * 181}, {"experience": "expert"},
                {"timeBudget": "60"}, {"bio": private + "\x00"}, {"displayName": None},
            ]],
            {**CONVERSATION, "value": {"turns": [{"q": "q", "answer": "", "mode": "m", "trace": private}]}},
            {**NOTE, "key": "another/project#7"},
            {**NOTE, "value": {"issue": {**ISSUE, "url": "javascript:void(0)"}}},
            {**NOTE, "value": {"issue": ISSUE, "draft": None}},
            *[{**NOTE, "value": {"issue": ISSUE, "work": work}} for work in [
                {"command": private}, {"patch": private}, {"check": {}}, {"outcome": "pass"},
                {"pr": {"body": private}}, {"pr": {"previousBody": private}},
            ]],
        ]:
            result = a.put(SYNC, json=invalid)
            self.assertEqual(result.status_code, 422, result)
            self.assertNotIn(private, result.text)
        self.assertEqual(a.put(SYNC, content=b"x" * (MAX_BODY + 1)).status_code, 413)
        self.assertEqual(a.get(SYNC).json(), {"records": []})

    def test_per_account_quota_and_tombstone_storage(self):
        self.login(self.browser)
        with patch("backend.sync.MAX_BYTES", 1):
            self.assertEqual(self.browser.put(SYNC, json=PROFILE).status_code, 413)
        with patch("backend.sync.MAX_RECORDS", 1):
            self.assertEqual(self.browser.put(SYNC, json=PROFILE).status_code, 200)
            self.assertEqual(self.browser.put(SYNC, json=NOTE).status_code, 413)
            deletion = {**PROFILE, "value": None, "version": 1}
            self.assertEqual(self.browser.put(SYNC, json=deletion).status_code, 200)
            self.assertEqual(self.browser.put(SYNC, json=NOTE).status_code, 413)

    @unittest.skipUnless(os.getenv("TEST_RLS_ROLE") == "1", "requires transactional CREATEROLE on a scratch DB")
    def test_minimal_runtime_privileges_and_database_policy(self):
        # A superuser test connection would otherwise bypass PostgreSQL RLS.
        # Use a random NOLOGIN role for this transaction, never commit the role or grants.
        role = "contriblens_test_" + secrets.token_hex(12)
        with self.db.connect() as connection:
            connection.exec_driver_sql(f"CREATE ROLE {role} NOLOGIN NOSUPERUSER NOBYPASSRLS")
            connection.exec_driver_sql(f"GRANT USAGE ON SCHEMA public TO {role}")
            connection.exec_driver_sql(f"GRANT SELECT, INSERT, UPDATE ON users, sync_records TO {role}")
            connection.exec_driver_sql(f"GRANT SELECT, INSERT, DELETE ON oauth_attempts TO {role}")
            connection.exec_driver_sql(f"GRANT SELECT, INSERT, UPDATE, DELETE ON browser_sessions TO {role}")
            connection.exec_driver_sql(f"SET LOCAL ROLE {role}")
            self.assertTrue(connection.scalar(select(func.row_security_active("sync_records"))))
            # The route sessions join the open transaction on this specific connection.
            with patch("backend.accounts.create_engine", return_value=connection):
                app = application()
                app.state.github_http = self.app.state.github_http
            with TestClient(app, base_url=ORIGIN, follow_redirects=False) as browser:
                for user in ("alice", "bob"):
                    self.login(browser, user)
                    self.assertEqual(browser.get(SYNC).json(), {"records": []})
                    self.assertEqual(browser.put(SYNC, json=PROFILE).status_code, 200)
                    self.assertEqual(browser.put(SYNC, json={**PROFILE, "version": 1}).status_code, 200)
                    self.assertEqual(browser.post("/api/logout", json={}).status_code, 200)
            # Query without any ORM filter to exercise the independent policy.
            for user in ("alice", "bob", None):
                uid = self.identities.get(user)
                connection.scalar(select(func.set_config("contriblens.owner", str(uid or ""), True)))
                self.assertEqual(connection.scalars(select(Record.owner_id)).all(), [uid] if uid else [])
            connection.rollback()
        with self.db.connect() as connection:
            self.assertFalse(connection.exec_driver_sql(
                "SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname = %s)", (role,)
            ).scalar())
