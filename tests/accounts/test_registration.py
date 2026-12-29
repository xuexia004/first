"""Owner-only GitHub App setup. Use mocked GitHub HTTP and a disposable PostgreSQL DB."""
import hashlib
import json
import os
from pathlib import Path
import secrets
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
from sqlalchemy import delete, func, update

from backend.accounts import CALLBACK, install_accounts
from backend.app import create_app
from backend.github_setup import COOKIE, FINISH, START, Registration
from backend.models import BrowserSession, LoginAttempt, User

ORIGIN = "https://private.contributions.example"
LOGIN = "/api/auth/github"
FAILURE = "/?auth=setup-error#space/account"
DB = os.getenv("TEST_DATABASE_URL", "")
CONFIG = dict(APP_ORIGIN=ORIGIN, GITHUB_CLIENT_ID="", GITHUB_CLIENT_SECRET="", DATABASE_URL=DB)
APP_RESPONSE = {
    "client_id": "Iv1.example-client", "client_secret": "test-client-secret",
    "pem": "test-unneeded-app-key", "webhook_secret": "test-unneeded-webhook-secret",
}
SESSION_TOKEN = "mock-provider-token"


class PrivateInstallation(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {**CONFIG, "GITHUB_APP_SETUP_DIR": str(self.path)}))

    def test_missing_or_partial_configuration_keeps_guest_mode(self):
        for field, value in (("GITHUB_APP_SETUP_DIR", ""), ("APP_ORIGIN", ""), ("DATABASE_URL", ""),
                             ("GITHUB_CLIENT_ID", "only-client"), ("GITHUB_CLIENT_SECRET", "only-secret")):
            with self.subTest(field=field), patch.dict(os.environ, {field: value}):
                app = FastAPI()
                install_accounts(app)
                self.assertIsNone(app.state.account_engine)
                with TestClient(app) as client:
                    self.assertEqual(client.get("/api/session").json(), {"configured": False, "user": None})
                    self.assertEqual(client.post(START, json={}).status_code, 404)
                    self.assertEqual(client.get(LOGIN).status_code, 503)

    def test_explicit_oauth_environment_disables_registration(self):
        with patch.dict(os.environ, GITHUB_CLIENT_ID="manual-client", GITHUB_CLIENT_SECRET="manual-secret",
                        DATABASE_URL="postgresql://localhost/unused"):
            app = FastAPI()
            install_accounts(app)
            self.addCleanup(app.state.account_engine.dispose)
            with TestClient(app) as client:
                self.assertEqual(client.get("/api/session").json(), {"configured": True, "user": None})
                self.assertEqual(client.post(START, json={}).status_code, 404)

    def test_https_origin_and_private_directory_required(self):
        with self.assertRaises(ValueError):
            Registration(self.path, "http://127.0.0.1:3000")
        with self.assertRaises(ValueError):
            Registration(self.path / "missing", ORIGIN)
        public_dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        public_dir.chmod(0o755)
        with self.assertRaises(ValueError):
            Registration(public_dir, ORIGIN)
        if os.name == "nt":
            # The hosted manifest flow requires POSIX modes. Local Windows
            # login uses DPAPI and must not fall back to a plaintext file.
            with self.assertRaisesRegex(ValueError, "0700"):
                Registration(self.path, ORIGIN)
            self.assertFalse((self.path / "github-client.json").exists())

    @unittest.skipUnless(os.name == "posix", "requires POSIX 0700/0600 permissions")
    def test_private_directory_atomic_save(self):
        registration = Registration(self.path, ORIGIN)
        registration.save(APP_RESPONSE)
        with self.assertRaises(FileExistsError):
            registration.save({**APP_RESPONSE, "client_secret": "replacement"})
        self.assertEqual(registration.credentials(), (APP_RESPONSE["client_id"], APP_RESPONSE["client_secret"]))
        with self.assertRaises(ValueError):
            Registration(self.path, "https://different.example").credentials()
        self.assertEqual(list(self.path.iterdir()), [registration.path])
        self.assertEqual(registration.path.stat().st_mode & 0o777, 0o600)


@unittest.skipUnless(DB, "set TEST_DATABASE_URL to a migrated scratch database")
class RegistrationFlow(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {**CONFIG, "GITHUB_APP_SETUP_DIR": str(self.path)}))
        self.uid = secrets.randbits(51) + 1
        self.attempts, self.calls = [], []
        self.reply = httpx.Response(201, json=APP_RESPONSE)
        self.app = self.application()
        self.browser = self.device(self.app)
        self.addCleanup(self.purge)

    def application(self):
        app = create_app()
        app.state.github_http = httpx.MockTransport(self.github)
        return app

    def device(self, app):
        return self.enterContext(TestClient(app, base_url=ORIGIN, follow_redirects=False))

    def purge(self):
        with self.app.state.account_engine.begin() as db:
            db.execute(delete(LoginAttempt).where(LoginAttempt.digest.in_(self.attempts)))
            db.execute(delete(BrowserSession).where(BrowserSession.owner_id == self.uid))
            db.execute(delete(User).where(User.github_id == self.uid))

    def github(self, request):
        self.calls.append(request.url.path)
        if request.url.path.startswith("/app-manifests/"):
            self.assertEqual(request.method, "POST")
            self.assertEqual(str(request.url), "https://api.github.com/app-manifests/code-local/conversions")
            self.assertEqual(request.headers["accept"], "application/vnd.github+json")
            return self.reply
        if request.url.path == "/login/oauth/access_token":
            self.assertEqual(request.method, "POST")
            self.assertEqual(str(request.url), "https://github.com/login/oauth/access_token")
            fields = parse_qs(request.content.decode())
            for key in ("client_id", "client_secret"):
                self.assertEqual(fields[key], [APP_RESPONSE[key]])
            self.assertEqual(fields["code"], ["oauth-code"])
            self.assertEqual(fields["redirect_uri"], [ORIGIN + CALLBACK])
            self.assertEqual(fields["code_verifier"], [self.verifier])
            return httpx.Response(200, json={"access_token": SESSION_TOKEN})
        self.assertEqual(request.method, "GET")
        self.assertEqual(str(request.url), "https://api.github.com/user")
        self.assertEqual(request.headers["authorization"], "Bearer " + SESSION_TOKEN)
        return httpx.Response(200, json={"id": self.uid, "login": "owner"})

    def private(self, response):
        for value in [APP_RESPONSE["client_secret"], APP_RESPONSE["pem"], APP_RESPONSE["webhook_secret"],
                      SESSION_TOKEN]:
            self.assertNotIn(value, response.text + str(response.headers))
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.headers["referrer-policy"], "no-referrer")

    def start(self):
        response = self.browser.post(START, json={}, headers={"Origin": ORIGIN, "Sec-Fetch-Site": "same-origin"})
        self.assertEqual(response.status_code, 200)
        self.private(response)
        info = response.json()
        state, self.nonce = info["state"], self.browser.cookies[COOKIE]
        self.assertNotEqual(state, self.nonce)
        self.attempts.append(hashlib.sha256(f"register.{state}.{self.nonce}".encode()).hexdigest())
        for flag in ("HttpOnly", "Secure", "SameSite=lax", "Path=/", "Max-Age=1800"):
            self.assertIn(flag, response.headers["set-cookie"])
        return info

    def finish(self, client, params, *, success=False, headers=None):
        response = client.get(FINISH, params=params, headers=headers)
        self.private(response)
        self.assertEqual(response.status_code, 303)
        self.assertEqual(response.headers["location"], LOGIN if success else FAILURE)

    def test_setup_requires_same_origin_json_and_requests_no_permissions(self):
        self.assertEqual(self.browser.get("/api/session").json(), {"configured": False, "user": None, "setup": True})
        for headers in ({}, {"Origin": "https://elsewhere.example"},
                        {"Origin": ORIGIN, "Sec-Fetch-Site": "cross-site"},
                        {"Origin": ORIGIN, "Content-Type": "text/plain"}):
            self.assertEqual(self.browser.post(START, headers=headers, json={}).status_code, 403)
        self.assertNotIn(COOKIE, self.browser.cookies)
        manifest = self.start()["manifest"]
        self.assertEqual(manifest["url"], ORIGIN)
        self.assertEqual(manifest["redirect_url"], ORIGIN + FINISH)
        self.assertEqual(manifest["callback_urls"], [ORIGIN + CALLBACK])
        self.assertFalse(manifest["default_permissions"])
        self.assertFalse(manifest["default_events"])
        self.assertFalse(manifest["hook_attributes"]["active"])
        self.assertFalse(manifest["public"])
        self.assertFalse(manifest["request_oauth_on_install"])
        self.assertEqual(self.calls, [])

    def test_callback_requires_original_browser_and_unexpired_state(self):
        data = {"state": self.start()["state"], "code": "code-local"}
        self.finish(self.device(self.app), data)
        self.finish(self.browser, {**data, "state": "invalid"})
        self.finish(self.browser, {**data, "state": [data["state"]] * 2})
        self.assertFalse(self.calls)
        with self.app.state.account_engine.begin() as db:
            result = db.execute(update(LoginAttempt).where(LoginAttempt.digest == self.attempts[-1])
                                .values(expires_at=func.now()))
            self.assertEqual(result.rowcount, 1)
        self.finish(self.browser, data)
        self.assertFalse(self.calls)

    def test_missing_invalid_or_denied_conversion_code_consumes_attempt(self):
        for values in ({}, {"code": "../other"}, {"code": ["code-local", "code-local"]},
                       {"code": "a" * 257}, {"code": "code-local", "error": "access_denied"}):
            state = self.start()["state"]
            self.finish(self.browser, {"state": state, **values})
            self.assertNotIn(COOKIE, self.browser.cookies)
            self.finish(self.browser, {"state": state, "code": "code-local"},
                        headers={"Cookie": f"{COOKIE}={self.nonce}"})
            self.assertEqual(self.calls, [])
        self.assertFalse(list(self.path.iterdir()))

    def test_failed_exchange_is_not_persisted_or_replayed(self):
        for n, reply in enumerate((
            httpx.Response(422, json=APP_RESPONSE),
            httpx.Response(302, headers={"Location": "https://external.invalid"}),
            httpx.Response(201, json={"client_id": "id-only"}),
            httpx.Response(201, json={**APP_RESPONSE, "client_secret": "invalid\nvalue"}),
        ), start=1):
            self.reply = reply
            params = {"state": self.start()["state"], "code": "code-local"}
            self.finish(self.browser, params)
            self.finish(self.browser, params, headers={"Cookie": f"{COOKIE}={self.nonce}"})
            self.assertEqual(len(self.calls), n)
            self.assertFalse(list(self.path.iterdir()))
            self.assertTrue(self.browser.get("/api/session").json()["setup"])

    def test_registration_activates_login_and_restores_only_client_credentials_on_restart(self):
        data = {"state": self.start()["state"], "code": "code-local"}
        self.finish(self.browser, data, success=True)
        self.assertNotIn(COOKIE, self.browser.cookies)
        self.finish(self.browser, data, headers={"Cookie": f"{COOKIE}={self.nonce}"})
        self.assertEqual(self.browser.post(START, json={}, headers={"Origin": ORIGIN}).status_code, 409)
        self.assertEqual(self.calls, ["/app-manifests/code-local/conversions"])
        saved, = self.path.iterdir()
        self.assertEqual(saved.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(saved.read_text()), {
            "origin": ORIGIN, "client_id": APP_RESPONSE["client_id"], "client_secret": APP_RESPONSE["client_secret"],
        })
        self.assertEqual(self.browser.get("/api/session").json(), {"configured": True, "user": None})

        fresh = self.device(self.application())
        response = fresh.get(LOGIN)
        self.private(response)
        self.assertEqual(response.status_code, 302)
        target = urlsplit(response.headers["location"])
        self.assertEqual((target.scheme, target.netloc, target.path), ("https", "github.com", "/login/oauth/authorize"))
        auth = parse_qs(target.query)
        self.assertEqual(auth["client_id"], [APP_RESPONSE["client_id"]])
        self.assertEqual(auth["redirect_uri"], [ORIGIN + CALLBACK])
        self.assertEqual(auth["code_challenge_method"], ["S256"])
        self.verifier = fresh.cookies["__Host-contriblens_oauth"]
        state = auth["state"][0]
        self.attempts.append(hashlib.sha256(f"{state}.{self.verifier}".encode()).hexdigest())
        logged_in = fresh.get(CALLBACK, params={"state": state, "code": "oauth-code"})
        self.private(logged_in)
        self.assertEqual(logged_in.headers["location"], "/")
        session = fresh.get("/api/session")
        self.private(session)
        self.assertEqual(session.json()["user"], {"login": "owner", "id": str(self.uid)})
        self.assertEqual(self.calls[1:], ["/login/oauth/access_token", "/user"])
