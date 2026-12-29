"""Non-recursive GitHub directory browsing. Offline tests with a fake upstream."""

import http.client
import json
import threading
import unittest
from unittest.mock import patch
from urllib.parse import urlencode

import server


REPO = "demo/tool"
REF = "a" * 40
META = {"private": False, "full_name": REPO, "default_branch": "release/v2"}
HEAD = [{"sha": REF, "commit": {"tree": {"sha": "b" * 40}}}]


def upstream(*entries, truncated=False):
    return {"tree": list(entries), "truncated": truncated}


def blob(name, size=100):
    return {"path": name, "type": "blob", "mode": "100644", "size": size}


class TreeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.host = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.worker = threading.Thread(target=cls.host.serve_forever, daemon=True)
        cls.worker.start()

    @classmethod
    def tearDownClass(cls):
        cls.host.shutdown()
        cls.host.server_close()
        cls.worker.join()

    def request(self, path="", ref=REF, extra=""):
        client = http.client.HTTPConnection(*self.host.server_address, timeout=3)
        try:
            query = urlencode({"repo": REPO, "path": path, "ref": ref})
            client.request("GET", "/api/tree?" + query + extra)
            response = client.getresponse()
            return response.status, json.loads(response.read())
        finally:
            client.close()

    def test_root_resolves_once_and_lists_special_entries_without_following_them(self):
        tree = upstream(
            blob("README.md"), blob("big.py", 500000),
            {"path": "src", "mode": "040000", "type": "tree"},
            {"path": "link", "mode": "120000", "type": "blob", "url": "https://invalid.example"},
            {"path": "sub", "mode": "160000", "type": "commit"},
        )
        with patch.object(server.GitHub, "get", side_effect=[(v, False) for v in (META, HEAD, tree)]) as get:
            code, result = self.request(ref="")
        self.assertEqual(code, 200)
        self.assertEqual(result["branch"], "release/v2")
        self.assertEqual(result["ref"], REF)
        self.assertFalse(result["truncated"])
        self.assertEqual(result["entries"], [
            {"name": "src", "kind": "dir"},
            {"name": "big.py", "kind": "file", "size": 500000},
            {"name": "link", "kind": "symlink"},
            {"name": "README.md", "kind": "file", "size": 100},
            {"name": "sub", "kind": "submodule"},
        ])
        self.assertEqual([c.args[0] for c in get.call_args_list], [
            f"/repos/{REPO}", f"/repos/{REPO}/commits?sha=release%2Fv2&per_page=1",
            f"/repos/{REPO}/git/trees/{REF}",
        ])

    def test_nested_path_encoded_as_one_revision_and_no_branch_lookup(self):
        rows = upstream(blob("foo.ts"), truncated=True)
        with patch.object(server.GitHub, "get", side_effect=[(META, False), (rows, False)]) as get:
            code, result = self.request(path="src/测试 #1")
        self.assertEqual(code, 200)
        self.assertTrue(result["truncated"])
        self.assertEqual(result["path"], "src/测试 #1")
        self.assertEqual(get.call_count, 2)
        self.assertEqual(get.call_args.args[0], f"/repos/{REPO}/git/trees/{REF}%3Asrc%2F%E6%B5%8B%E8%AF%95%20%231")

    def test_bad_paths_and_floating_subdirectory_rejected_before_api(self):
        with patch.object(server.GitHub, "get") as get:
            for path in ("../a", "/root", "src/", "foo:bar", "%2E%2e/foo", "src\\file"):
                with self.subTest(path=path):
                    self.assertEqual(self.request(path)[0], 400)
            self.assertEqual(self.request("src", ref="")[0], 400)
            self.assertEqual(self.request(ref="main")[0], 400)
            self.assertEqual(self.request(extra="&path=x")[0], 400)
            self.assertEqual(self.request(extra="&recursive=1")[0], 400)
            get.assert_not_called()

    def test_non_public_rejected_and_filtered_entries_report_incomplete(self):
        with patch.object(server.GitHub, "get", return_value=({**META, "private": True}, False)) as get:
            self.assertEqual(self.request()[0], 404)
            get.assert_called_once()
        rows = upstream(blob("../bad"), blob("dir/sub"), blob("valid.py"))
        with patch.object(server.GitHub, "get", side_effect=[(META, False), (rows, False)]):
            code, result = self.request()
        self.assertEqual(code, 200)
        self.assertEqual([item["name"] for item in result["entries"]], ["valid.py"])
        self.assertTrue(result["truncated"])

    def test_limit_and_empty_directory(self):
        for items in [[], [blob("a"), blob("b")]]:
            with patch.object(server.investigation, "PATH_LIMIT", 1), patch.object(
                server.GitHub, "get", side_effect=[(META, False), (upstream(*items), False)]
            ):
                code, result = self.request()
            self.assertEqual(code, 200)
            self.assertEqual(len(result["entries"]), min(1, len(items)))
            self.assertEqual(result["truncated"], len(items) > 1)


if __name__ == "__main__":
    unittest.main()
