"""Release metadata, public/private boundary and first-party request counters."""
from datetime import date, timedelta
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import server
from backend.analytics import Counts
from backend.app import create_app
from backend.pages import Site

ROOT = Path(__file__).resolve().parents[2]
ORIGIN = "https://contriblens.example"


class SiteTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db = str(self.folder / "metrics.sqlite")
        public = self.folder / "dist"
        public.mkdir()
        for name in ["privacy.html", "terms.html", "404.html"]:
            shutil.copy(ROOT / "public" / name, public)
        shutil.copy(ROOT / "index.html", public)
        self.enterContext(patch.object(server, "DIST", public))
        self.enterContext(patch.dict(os.environ, {"APP_ORIGIN": ORIGIN, "CONTRIBLENS_ANALYTICS_DB": self.db},
                                     clear=True))

    def client(self, **env):
        with patch.dict(os.environ, env):
            return self.enterContext(TestClient(create_app(), base_url=ORIGIN))

    def test_private_by_default_and_never_index_previews(self):
        client = self.client()
        self.assertIn("Disallow: /\n", client.get("/robots.txt").text)
        self.assertIn("noindex", client.get("/").headers["x-robots-tag"])
        for origin in ("http://localhost:3000", "https://private.preview.chatgpt.site",
                       "https://private.preview.chatgpt.site:443"):
            with self.subTest(origin=origin), patch.dict(os.environ, APP_ORIGIN=origin, SITE_INDEXABLE="1"):
                self.assertFalse(Site().indexable)
        with patch.dict(os.environ, SITE_INDEXABLE="1", GITHUB_APP_SETUP_DIR="personal"):
            self.assertFalse(Site().indexable)

    def test_public_canonical_and_query_privacy(self):
        client = self.client(SITE_INDEXABLE="1")
        self.assertIn("Allow: /\n", client.get("/robots.txt").text)
        self.assertIn("Disallow: /api/", client.get("/robots.txt").text)
        home = client.get("/")
        self.assertNotIn("noindex", home.text)
        self.assertIn('content="' + ORIGIN + '/share.jpg"', home.text)
        query = client.get("/?q=private-string")
        self.assertIn("noindex", query.text)
        self.assertNotIn("private-string", query.text)
        self.assertIn("noindex", client.get("/index.html").headers["x-robots-tag"])
        sitemap = client.get("/sitemap.xml").text
        self.assertEqual(sitemap.count("<loc>"), 3)
        self.assertNotIn("/api", sitemap)
        self.assertNotIn("_reports", sitemap)

    def test_legal_notice_and_missing_page(self):
        client = self.client(SITE_OPERATOR="<Test>", SITE_CONTACT_EMAIL="admin@example.org")
        for path in ("/privacy", "/terms"):
            response = client.get(path)
            self.assertIn('href="mailto:admin@example.org"', response.text)
            self.assertIn("&lt;Test&gt;", response.text)
            self.assertNotIn("<Test>", response.text)
        missing = client.get("/gone")
        self.assertEqual(missing.status_code, 404)
        self.assertIn("找不到这个页面", missing.text)
        self.assertEqual(client.get("/api/absent").status_code, 404)
        self.assertIn("error", client.get("/api/absent").json())

    def test_anonymous_totals_and_owner_report(self):
        flags = dict(CONTRIBLENS_OWNER_REPORT="1", CONTRIBLENS_HTTPS_EDGE="1")
        client = self.client(**flags)
        self.assertEqual(client.get("/_reports/usage").status_code, 404)
        self.assertFalse(client.get("/?q=sensitive-term").cookies)
        client.head("/")
        client.get("/api/search")
        client.get("/api/session")
        client.get("/missing")
        self.assertEqual(Counts(self.db).report()[0][1], [1, 0, 0, 0, 0, 0, 0])
        self.assertNotIn(b"sensitive-term", Path(self.db).read_bytes())
        owner = self.client(**flags, GITHUB_APP_SETUP_DIR=str(self.folder / "personal"))
        response = owner.get("/_reports/usage")
        self.assertIn("首页访问", response.text)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertIn("noindex", response.headers["x-robots-tag"])

    def test_retention_and_unknown_events(self):
        counts = Counts(self.db)
        start = date(2026, 1, 1)
        with patch("backend.analytics.today", return_value=start):
            counts.increment("search")
            counts.increment("unknown")
        with patch("backend.analytics.today", return_value=start + timedelta(days=29)):
            counts.increment("search")
            self.assertEqual(len(counts.report()), 2)
        with patch("backend.analytics.today", return_value=start + timedelta(days=30)):
            self.assertEqual(counts.report(), [("2026-01-30", [0, 0, 1, 0, 0, 0, 0])])
        self.assertNotIn(b"unknown", Path(self.db).read_bytes())
