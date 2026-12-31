"""Exercise the standard-library guest API without credentials or GitHub access."""

import http.client
import json
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import server
from backend import discovery


class GuestDiscovery(unittest.TestCase):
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

    def setUp(self):
        for func in (discovery._stream, discovery._repository, discovery._status):
            func.cache_clear()
            self.addCleanup(func.cache_clear)
        self.opener = self.enterContext(patch("server.build_opener")).return_value.open

    def request(self, path, expected=200, method="GET"):
        client = http.client.HTTPConnection(*self.httpd.server_address, timeout=5)
        try:
            client.request(method, "/api/" + path)
            response = client.getresponse()
            self.assertEqual(response.status, expected)
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            raw = response.read()
            if method == "HEAD":
                self.assertEqual(raw, b"")
                return
            return json.loads(raw)
        finally:
            client.close()

    def test_get_dispatch_query_decoding_and_optional_arguments(self):
        for path, name, arguments in (
            ("discover", "discover", {}),
            ("discover?language=C%2B%2B", "discover", {"language": "C++"}),
            ("discover?refresh=1", "discover", {"refresh": "1"}),
            ("repository?repo=demo%2Fapp", "repository", {"repo": "demo/app"}),
            ("issue-status?repo=demo/app&number=2", "issue_status", {"repo": "demo/app", "number": "2"}),
            ("issue-status?page=3&repo=demo%2Fapp&number=2", "issue_status",
             {"repo": "demo/app", "number": "2", "page": "3"}),
        ):
            with self.subTest(path=path), patch.object(discovery, name, return_value=arguments) as action:
                self.assertEqual(self.request(path), arguments)
                action.assert_called_once_with(**arguments)
        self.opener.assert_not_called()

    def test_contributing_requires_one_repository_and_optional_pinned_revision(self):
        ref = "a" * 40
        with patch("backend.contributing.read", return_value={"status": "missing"}) as read:
            self.assertEqual(self.request("contributing?repo=a/b&ref=" + ref)["status"], "missing")
            read.assert_called_once_with(repo="a/b", ref=ref)
        for path in ("contributing", "contributing?repo=a/b&ref=main",
                     "contributing?repo=a/b&repo=b/c", "contributing?repo=a/b&path=private"):
            self.assertIn("error", self.request(path, 400))
        self.opener.assert_not_called()

    def test_invalid_and_non_get_requests_do_not_query_github(self):
        for path in (
            "discover?language=Go&language=Rust", "discover?language=unknown", "discover?extra=yes",
            "discover?refresh=2", "discover?refresh=1&refresh=1",
            "repository", "repository?repo=", "repository?repo=demo/app&repo=demo/app",
            "issue-status?repo=demo/app", "issue-status?repo=demo/app&number=1&page=0",
            "issue-status?repo=demo/app&number=1&page=1&page=2",
        ):
            with self.subTest(path=path):
                self.assertIn("error", self.request(path, 400))
        for path in ("discover", "repository?repo=demo/app", "issue-status?repo=demo/app&number=1"):
            self.request(path, 405, "HEAD")
            self.assertIn("error", self.request(path, 404, "POST"))
        self.opener.assert_not_called()

    def test_slot_limit_error_translation_and_user_agent(self):
        slot = threading.BoundedSemaphore(1)
        with patch.object(server, "READ_SLOTS", slot):
            with slot:
                for path in ("discover", "repository?repo=demo/app", "issue-status?repo=demo/app&number=1"):
                    self.assertIn("error", self.request(path, 429))
            self.opener.assert_not_called()
            self.opener.side_effect = HTTPError("https://api.github.com", 404, "Not Found", {}, None)
            self.assertIn("error", self.request("repository?repo=demo/app", 404))
            request = self.opener.call_args.args[0]
            self.assertEqual(request.get_header("User-agent"), "ContribLens/0.7")
            self.assertEqual(request.full_url, "https://api.github.com/repos/demo/app")
            self.assertTrue(slot.acquire(blocking=False))
            slot.release()
