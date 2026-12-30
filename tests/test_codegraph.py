"""Offline checks for the graph boundary, version-pinned cache and traversal."""
from contextlib import closing
import io
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile, ZipInfo

from backend import codegraph as cg

REPO = "user/Project"
REF = "a" * 40
FOCUS = "function:" + "1" * 32
SAME = "function:" + "2" * 32
PARENT = "function:" + "3" * 32
CHILD = "function:" + "4" * 32
SOURCE = '''# unrelated preamble
def run():
    return read()

def entry():
    return run()

def read():
    return 1
'''


def snapshot(items, ref=REF):
    data = io.BytesIO()
    with ZipFile(data, "w") as z:
        z.comment = ref.encode()
        for path, text in items.items():
            info = ZipInfo(f"Project-{ref}/{path}")
            # Windows normalizes backslashes at construction. Preserve the original
            # archive bytes so the reader actually encounters the invalid member.
            info.filename = info.orig_filename
            if text is None:
                info.external_attr = (stat.S_IFLNK | 0o777) << 16
            z.writestr(info, text or "../../secret.py")
    return data.getvalue()


def fixture_db(path):
    path.parent.mkdir()
    with closing(sqlite3.connect(path)) as db:
        db.executescript("""
          CREATE TABLE nodes(id TEXT PRIMARY KEY, name TEXT, kind TEXT, file_path TEXT,
            start_line INTEGER, end_line INTEGER, signature TEXT, qualified_name TEXT);
          CREATE TABLE edges(source TEXT, target TEXT, kind TEXT, line INTEGER);
        """)
        db.executemany("INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?)", [
            (FOCUS, "run", "function", "api.py", 2, 3, "()", "api::run"),
            (SAME, "run", "function", "other.py", 1, 1, "()", "other::run"),
            (PARENT, "entry", "function", "api.py", 5, 6, "()", "api::entry"),
            (CHILD, "read", "function", "api.py", 8, 9, "()", "api::read"),
        ])
        db.executemany("INSERT INTO edges VALUES (?,?,?,?)", [
            (PARENT, FOCUS, "calls", 6), (PARENT, FOCUS, "calls", 6),
            (FOCUS, CHILD, "calls", 3), (FOCUS, SAME, "references", 2),
            (CHILD, SAME, "calls", 9),
        ])
        db.commit()


class GraphTests(unittest.TestCase):
    def setUp(self):
        self.folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, CODEGRAPH_BIN=sys.executable,
                                     CODEGRAPH_CACHE_DIR=self.folder, CODEGRAPH_DISABLED="0"))
        self.meta = self.enterContext(patch.object(cg.GitHub, "get",
                          return_value=({"full_name": REPO, "private": False}, False)))
        self.blob = snapshot({"api.py": SOURCE, "other.py": "def run(): pass"})
        self.opener = self.enterContext(patch.object(cg, "build_opener"))
        self.opener.return_value.open.side_effect = lambda *args, **kwargs: io.BytesIO(self.blob)
        self.invoke = self.enterContext(patch.object(cg, "_run", side_effect=self.cli))

    def cli(self, command, cwd, home, *args, timeout=8):
        if args == ("--version",):
            return cg.VERSION
        if args == ("init", "--local-only", "--yes"):
            fixture_db(cwd / ".codegraph" / "codegraph.db")
            return ""
        self.assertEqual(args, ("status", "--json"))
        return json.dumps(dict(version=cg.VERSION, index={"state": "complete", "filesWithParseErrors": 1},
                               fileCount=2, nodeCount=4, edgeCount=5))

    @staticmethod
    def do(action="prepare", **fields):
        return cg.graph({"repo": REPO, "ref": REF, "action": action, **fields})

    def reject(self, expected, *args, **kwargs):
        with self.assertRaises(cg.ScanError) as err:
            self.do(*args, **kwargs)
        self.assertEqual(err.exception.status, expected)

    def location(self):
        return next(Path(self.folder).rglob("stats.json")).parent

    def test_rejects_untrusted_input_before_any_io(self):
        for fields in ({"repo": "foo/.."}, {"ref": "HEAD"}, {"action": ["prepare"]}, {"path": "/tmp"},
                       {"id": FOCUS}, {"action": "install"}):
            self.reject(400, **fields)
        for terms in ([], ["x"] * 7, "search", ["untrusted", 1], ["*"], ["a/b"], ["x" * 71]):
            self.reject(400, "search", terms=terms)
        self.reject(400, "inspect", id="' OR 1=1")
        self.meta.assert_not_called()
        self.invoke.assert_not_called()

    def test_scope_and_expiry(self):
        self.reject(409, "search", terms=["run"])
        result = self.do()
        self.assertFalse(result["cached"])
        self.assertEqual(result["nodes"], 4)
        self.assertIn("解析错误", result["warnings"][0])
        self.assertTrue(self.do(repo=REPO.lower(), ref=REF.upper())["cached"])
        self.meta.assert_called_once()
        url = self.opener.return_value.open.call_args.args[0].full_url
        self.assertEqual(url, f"https://codeload.github.com/{REPO}/zip/{REF}")
        self.reject(409, "inspect", ref="b" * 40, id=FOCUS)
        self.reject(409, "inspect", repo="org/other", id=FOCUS)
        os.utime(self.location() / "stats.json", (1000, 1000))
        self.reject(409, "inspect", id=FOCUS)
        self.meta.return_value = ({"full_name": REPO, "private": True}, False)
        self.reject(404)

    def test_private_or_mismatched_upstream_cannot_build(self):
        for name, private in [(REPO, True), ("other/p", False), (REPO, None)]:
            self.meta.return_value = (dict(full_name=name, private=private), False)
            self.reject(404)
        self.opener.assert_not_called()
        self.invoke.assert_not_called()

    def test_installation_and_disabled_mode(self):
        with patch.dict(os.environ, CODEGRAPH_BIN="relative/tool"):
            self.reject(503)
        self.meta.assert_not_called()
        self.invoke.side_effect = None
        self.invoke.return_value = "0.0.0"
        self.reject(503)
        self.opener.assert_not_called()
        with patch.dict(os.environ, CODEGRAPH_DISABLED="1"):
            self.reject(503)
            self.reject(503, "inspect", id=FOCUS)

    def test_only_plain_source_in_archive(self):
        self.blob = snapshot({
            "link.py": None, "../escaped.py": "bad", ".codegraph/a.py": "bad", ".git/config": "bad",
            "api.py": SOURCE, "other.py": "def run(): pass", "sub/../over.py": "bad", "sub\\bad.py": "bad",
            "node_modules/dependency.js": "bad", "package.json": "bad", ".env": "bad", "binary.py": b"\0",
            "src/valid.ts": "const ok = 1",
        })
        self.do()
        root = self.location() / "src"
        files = {p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file()}
        self.assertEqual(files, {"api.py", "other.py", "src/valid.ts", ".codegraph/codegraph.db"})
        self.assertFalse((root.parent / "escaped.py").exists())

    def test_wrong_commit_and_excessive_archive(self):
        self.reject(409, ref="b" * 40)
        for name in ("_TOTAL", "_ARCHIVE", "_ENTRIES"):
            with patch.object(cg, name, 1):
                self.reject(413)
        self.assertFalse(list(Path(self.folder).rglob("stats.json")))

    def test_offline_literal_search_and_inspect_by_id(self):
        self.do()
        self.invoke.reset_mock()
        self.meta.reset_mock()
        self.opener.reset_mock()
        self.assertEqual(self.do("search", terms=["z_z"])["nodes"], [])
        self.assertEqual(self.do("search", terms=["api.run"])["nodes"][0]["id"], FOCUS)
        rows = self.do("search", terms=["ru", "read"])["nodes"]
        self.assertEqual([n["name"] for n in rows[:2]], ["run", "read"])
        result = self.do("inspect", id=FOCUS)
        self.assertEqual(result["node"]["snippet"], "def run():\n    return read()")
        self.assertEqual([n["id"] for n in result["callers"]], [PARENT])
        self.assertEqual([n["id"] for n in result["callees"]], [CHILD])
        self.assertFalse(result["truncated"])
        self.reject(404, "inspect", id="class:" + "f" * 32)
        self.meta.assert_not_called()
        self.opener.assert_not_called()
        self.invoke.assert_not_called()

    def test_locked_graph_is_busy(self):
        with cg._SLOT:
            self.reject(429)
        self.assertFalse(self.do()["cached"])

    def test_many_callers_and_credential_mask(self):
        self.do()
        root = self.location() / "src"
        (root / "other.py").write_text("password = 'sample-not-a-credential'", "utf-8")
        with closing(sqlite3.connect(root / ".codegraph/codegraph.db")) as db:
            for i in range(20):
                key = f"method:{i:032x}"
                db.execute("INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?)",
                           (key, f"call{i}", "method", "other.py", 1, 1, None, "other"))
                db.execute("INSERT INTO edges VALUES (?,?,?,?)", (key, FOCUS, "calls", i))
            db.commit()
        data = self.do("inspect", id=FOCUS)
        self.assertEqual(len(data["callers"]), 12)
        self.assertTrue(data["truncated"])
        self.assertNotIn("sample-not-a-credential", str(data))


class WorkerTests(unittest.TestCase):
    def test_clean_environment_and_deadline(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, GITHUB_TOKEN="local-only"):
            out = cg._run([sys.executable], tmp, tmp, "-I", "-c", "import os,json;print(json.dumps(dict(os.environ)))")
            env = json.loads(out)
            self.assertNotIn("GITHUB_TOKEN", env)
            self.assertEqual(env["CODEGRAPH_NO_DOWNLOAD"], "1")
            self.assertEqual(env["CODEGRAPH_TELEMETRY"], "0")
            with self.assertRaises(cg.ScanError) as err:
                cg._run([sys.executable], tmp, tmp, "-I", "-c", "import time;time.sleep(3)", timeout=0.1)
            self.assertEqual(err.exception.status, 504)
