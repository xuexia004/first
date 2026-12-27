"""Exercise the release boundary offline with a mock transport peer and a real ASGI app."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import server
from backend.app import create_app
from backend.guard import RateLimits, budget

ORIGIN = "https://contriblens.example"
PROXY = "172.30.76.2"
ZONE = dict(APP_ORIGIN=ORIGIN, CONTRIBLENS_TRUSTED_PROXY=PROXY)
FORWARDED = {"X-Forwarded-Proto": "https", "X-Forwarded-For": "192.0.2.5"}
EXAMPLE = {"action": "example", "number": 218, "title": "Document timeout defaults"}


class ReleaseBoundary(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {
            "APP_ORIGIN": "", "GITHUB_CLIENT_ID": "", "GITHUB_CLIENT_SECRET": "", "DATABASE_URL": "",
            "GITHUB_APP_SETUP_DIR": "", "CONTRIBLENS_TRUSTED_PROXY": "", "CONTRIBLENS_HTTPS_EDGE": "",
        }))
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (folder / "assets").mkdir()
        for name in ("index.html", "assets/app-Abc_1234.js", "assets/app.js", "404.html"):
            (folder / name).write_text(name * 1500, encoding="utf-8")
        self.enterContext(patch.object(server, "DIST", folder))

    def client(self, host="http://127.0.0.1", peer="127.0.0.1", **settings):
        with patch.dict(os.environ, settings):
            return self.enterContext(TestClient(
                create_app(), base_url=host, client=(peer, 10080), follow_redirects=False
            ))

    def test_https_and_header_policy(self):
        client = self.client(ORIGIN, APP_ORIGIN=ORIGIN)
        response = client.get("/api/session")
        self.assertEqual(response.status_code, 200)
        self.assertIn("max-age=31536000", response.headers["strict-transport-security"])
        self.assertIn("form-action 'self' https://github.com", response.headers["content-security-policy"])
        self.assertEqual(response.headers["permissions-policy"].split(",")[0], "camera=()")
        self.assertEqual(response.headers["referrer-policy"], "no-referrer")
        self.assertEqual(response.headers["x-frame-options"], "DENY")
        self.assertEqual(response.headers["x-content-type-options"], "nosniff")
        self.assertEqual(client.get("/", headers={"Host": "other.example"}).status_code, 400)

    def test_only_explicit_proxy_can_assert_scheme_and_host(self):
        client = self.client("http://contriblens.example", "192.0.2.7", **ZONE)
        result = client.get("/page?code=query", headers={**FORWARDED, "Host": "other.example"})
        self.assertEqual(result.status_code, 308)
        self.assertEqual(result.headers["location"], ORIGIN + "/page")
        self.assertNotIn("strict-transport-security", result.headers)
        self.assertEqual(client.post("/api/lab", headers=FORWARDED, json=EXAMPLE).status_code, 403)
        refused = client.get("/api/auth/github/callback?code=example", headers=FORWARDED)
        self.assertEqual(refused.status_code, 403)
        self.assertNotIn("location", refused.headers)
        proxy = self.client("http://contriblens.example", PROXY, **ZONE)
        self.assertEqual(proxy.get("/api/session").status_code, 403)
        self.assertEqual(proxy.get("/api/session", headers=FORWARDED).status_code, 200)
        self.assertEqual(proxy.get("/api/session", headers={**FORWARDED, "Host": "other.example"}).status_code, 400)
        self.assertEqual(self.client(**ZONE).get("/api/health").status_code, 200)

    def test_proxy_options_fail_closed(self):
        for settings in (
            {"APP_ORIGIN": "http://contriblens.example"},
            {"CONTRIBLENS_TRUSTED_PROXY": PROXY},
            {**ZONE, "CONTRIBLENS_HTTPS_EDGE": "1"},
            {**ZONE, "CONTRIBLENS_TRUSTED_PROXY": "*"},
            {**ZONE, "APP_ORIGIN": "http://127.0.0.1"},
        ):
            with self.subTest(settings=settings), patch.dict(os.environ, settings), self.assertRaises(ValueError):
                create_app()

    def test_owner_only_ingress_keeps_loopback_and_accepts_public_origin(self):
        client = self.client(APP_ORIGIN=ORIGIN, CONTRIBLENS_HTTPS_EDGE="1")
        r = client.get("/api/session")
        self.assertIn("strict-transport-security", r.headers)
        for origin in ("http://127.0.0.1", ORIGIN):
            r = client.post("/api/lab", headers={"Origin": origin, "Sec-Fetch-Site": "same-origin"}, json=EXAMPLE)
            self.assertEqual(r.status_code, 200)
        self.assertNotIn("strict-transport-security", self.client().get("/api/session").headers)

    def test_origin_and_json_validation_precede_execution(self):
        client = self.client(ORIGIN, APP_ORIGIN=ORIGIN)
        with patch("lab.run_lab") as action:
            for headers in [
                {"Origin": "https://another.example"},
                {"Origin": ORIGIN, "Sec-Fetch-Site": "same-site"},
                {"Sec-Fetch-Site": "cross-site"},
            ]:
                self.assertEqual(client.post("/api/lab", headers=headers, json=EXAMPLE).status_code, 403)
            for body in ['{"action":"example","action":"check"}', '{"title":1e5000}', '{"title":NaN}',
                         '{"title":"\\ud800"}', '{"action":"example","path":"docs/readme.md"}']:
                self.assertEqual(client.post("/api/lab", headers={"Content-Type": "application/json"},
                                             content=body).status_code, 400)
            action.assert_not_called()
        with patch("assistant_local.propose") as model:
            for data in ({"title": "Test", "path": "../file"}, {"title": " ", "path": "docs.md"}):
                self.assertEqual(client.post("/api/assistant", json=data).status_code, 400)
            model.assert_not_called()
        with patch("github_search.search") as read:
            self.assertEqual(client.get("/api/search?q=x", headers={"Sec-Fetch-Site": "cross-site"}).status_code, 403)
            self.assertEqual(client.get("/api/search?q=" + "q" * 8200).status_code, 414)
            read.assert_not_called()

    def test_budgets_recover_and_untrusted_headers_do_not_override_peer(self):
        client = self.client(APP_ORIGIN=ORIGIN, CONTRIBLENS_HTTPS_EDGE="1")
        count = budget("/api/search")[1]
        with patch("backend.guard.monotonic", return_value=100) as clock, patch("github_search.search", return_value={}) as read:
            for i in range(count):
                self.assertEqual(client.get("/api/search?q=x", headers={"X-Forwarded-For": f"192.0.2.{i}"}).status_code, 200)
            clock.return_value = 115
            limited = client.get("/api/search?q=x")
            self.assertEqual(limited.status_code, 429)
            self.assertEqual(limited.headers["retry-after"], "45")
            self.assertEqual(read.call_count, count)
            self.assertEqual(client.get("/api/session").status_code, 200)
            clock.return_value = 160
            self.assertEqual(client.get("/api/search?q=x").status_code, 200)

    def test_trusted_proxy_separates_clients_and_shared_budget_is_bounded(self):
        proxy = self.client("http://contriblens.example", PROXY, **ZONE)
        with patch("github_search.search", return_value={}):
            limit = budget("/api/search")[1]
            for _ in range(limit):
                self.assertEqual(proxy.get("/api/search?q=x", headers=FORWARDED).status_code, 200)
            self.assertEqual(proxy.get("/api/search?q=x", headers=FORWARDED).status_code, 429)
            other = {**FORWARDED, "X-Forwarded-For": "192.0.2.6"}
            self.assertEqual(proxy.get("/api/search?q=x", headers=other).status_code, 200)
        limits = RateLimits()
        for n in range(limit * 8):
            self.assertFalse(limits.retry_after("/api/scan", str(n)))
        self.assertGreater(limits.retry_after("/api/scan", "another peer"), 0)

    def test_cache_gzip_and_json_errors(self):
        client = self.client()
        for path in ("/api/none", "/api"):
            error = client.get(path)
            self.assertEqual(error.status_code, 404)
            self.assertTrue(error.json()["error"])
            self.assertEqual(error.headers["cache-control"], "no-store")
        self.assertIn("404.html", client.get("/none").text)
        asset = client.get("/assets/app-Abc_1234.js", headers={"Accept-Encoding": "gzip"})
        self.assertEqual(asset.headers["content-encoding"], "gzip")
        self.assertIn("immutable", asset.headers["cache-control"])
        self.assertNotIn("immutable", client.get("/assets/app.js").headers["cache-control"])
        self.assertNotIn("immutable", client.get("/assets/missing-Abc_1234.js").headers["cache-control"])
        with patch("github_search.search", return_value={"open": "x" * 5000}):
            self.assertEqual(client.get("/api/search?q=example").headers["content-encoding"], "gzip")
        with patch("lab.run_lab", return_value={"private": "x" * 5000}):
            response = client.post("/api/lab", json=EXAMPLE)
            self.assertNotIn("content-encoding", response.headers)
            self.assertEqual(response.headers["cache-control"], "no-store")
