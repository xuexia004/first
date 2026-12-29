"""Guest access to Star counts through the full ASGI application."""

import os
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend import stars
from backend.app import create_app
from server import ScanError


class StarAPI(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"DATABASE_URL": ""}))
        self.lookup = self.enterContext(patch.object(stars, "_lookup"))
        self.client = self.enterContext(TestClient(create_app()))

    def test_encoded_batch_and_missing_counts(self):
        self.lookup.return_value = {"stars": {"a/one": 0}}
        response = self.client.get("/api/repo-stars?repos=B%2Ftwo%2Ca%2Fone")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.json(), {"stars": {"a/one": 0}})
        self.assertEqual(self.lookup.call_args.args[0], ("a/one", "b/two"))

    def test_invalid_or_ambiguous_requests_do_not_touch_upstream(self):
        for params in (
            "", "?repos=", "?repo=a/one", "?repos=a/one&repos=b/two", "?repos=a/one&repos=a/one",
            "?repos=a/one&sort=stars", "?repos=a/one%2C", "?repos=a/one%20is%3Aprivate",
        ):
            with self.subTest(params=params):
                response = self.client.get("/api/repo-stars" + params)
                self.assertEqual(response.status_code, 400)
                self.assertIn("error", response.json())
        self.lookup.assert_not_called()

    def test_upstream_rate_limit_is_not_reported_as_zero(self):
        self.lookup.side_effect = ScanError(429, "稍后再试")
        response = self.client.get("/api/repo-stars?repos=a/one,b/two")
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.json(), {"error": "稍后再试"})

    def test_repository_picker_accepts_only_single_values(self):
        with patch.object(stars, "_search", return_value={"items": [], "incomplete": False}) as find:
            for query in ["", "?minStars=2&minStars=3", "?maxStars=1&owner=user", "?minStars=2&maxStars=1"]:
                self.assertEqual(self.client.get("/api/star-repos" + query).status_code, 400)
            find.assert_not_called()
            resp = self.client.get("/api/star-repos?minStars=5&maxStars=99&language=C%2B%2B")
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(find.call_args.args[:3], (5, 99, "C++"))
            self.assertEqual(resp.json(), {"items": [], "incomplete": False})
