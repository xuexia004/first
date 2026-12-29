"""FastAPI routing and request limits for public trend snapshots."""

import os
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend import trends
from backend.app import create_app
from investigation import ScanError


class TrendsAPI(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"DATABASE_URL": ""}))
        self.enterContext(patch.object(trends, "_CACHE", {}))
        self.load = self.enterContext(patch.object(trends, "_load", return_value={"items": []}))
        self.client = self.enterContext(TestClient(create_app()))

    def test_public_default_and_named_windows(self):
        for params, days, metric in [
            ("", "7", "issues"), ("?days=1", "1", "issues"),
            ("?metric=stars", "7", "stars"), ("?metric=stars&days=30", "30", "stars"),
        ]:
            with self.subTest(params=params):
                response = self.client.get("/api/trends" + params)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers["cache-control"], "no-store")
                self.assertEqual(response.json(), {"items": []})
                self.load.assert_called_with(days, metric)

    def test_invalid_windows_and_duplicates_do_not_contact_upstream(self):
        for params in [
            "days=1&days=7", "metric=stars&metric=stars", "metric=", "days=", "days=60",
            "metric=pull", "repo=org/project", "query=foo", "metric=issues&days=7&foo=1",
        ]:
            with self.subTest(params=params):
                response = self.client.get("/api/trends?" + params)
                self.assertEqual(response.status_code, 400)
                self.assertIn("error", response.json())
        self.load.assert_not_called()

    def test_upstream_timeout_yields_explicit_api_error(self):
        self.load.side_effect = ScanError(504, "趋势超时")
        response = self.client.get("/api/trends")
        self.assertEqual(response.status_code, 504)
        self.assertEqual(response.json(), {"error": "趋势超时"})
