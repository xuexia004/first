import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import mcp_server
from server import ScanError


def request(number, method, **params):
    return {"jsonrpc": "2.0", "id": number, "method": method, "params": params}


INITIALIZE = request(1, "initialize", protocolVersion="2025-06-18", capabilities={},
                     clientInfo={"name": "test", "version": "1"})
READY = {"jsonrpc": "2.0", "method": "notifications/initialized"}


class MCPTests(unittest.TestCase):
    def run_server(self, messages):
        raw = b"".join((m if isinstance(m, bytes) else json.dumps(m).encode()) + b"\n" for m in messages)
        result = subprocess.run(
            [sys.executable, "-B", str(Path(mcp_server.__file__).resolve())],
            input=raw, capture_output=True, check=True, timeout=8,
        )
        self.assertEqual(result.stderr, b"")
        return [json.loads(line) for line in result.stdout.splitlines()]

    def test_stdio_handshake_and_real_offline_patch(self):
        patch_args = {"path": "src/demo.py", "original": "name = 'one'\n", "edited": "name = '新名字'\n"}
        replies = self.run_server([
            INITIALIZE, READY, request("ping", "ping"), request(2, "tools/list"),
            request(3, "tools/call", name="check_patch", arguments=patch_args),
        ])
        self.assertEqual([reply["id"] for reply in replies], [1, "ping", 2, 3])
        self.assertEqual(replies[0]["result"]["protocolVersion"], "2025-06-18")
        self.assertEqual(replies[1]["result"], {})
        tools = replies[2]["result"]["tools"]
        self.assertEqual({t["name"] for t in tools},
                         {"search", "evidence", "scan", "context", "file", "pr", "check_patch"})
        self.assertTrue(all(t["annotations"]["readOnlyHint"] for t in tools))
        report = json.loads(replies[3]["result"]["content"][0]["text"])
        self.assertIn("+name = '新名字'", report["patch"])
        self.assertEqual((report["added"], report["removed"]), (1, 1))
        self.assertTrue(all(check["passed"] for check in report["checks"]))

    def test_protocol_errors_keep_session_usable(self):
        replies = self.run_server([
            b"bad JSON", request(0, "tools/list"), INITIALIZE, READY,
            request(2, "tools/call", name="scan", arguments={"repo": "../x"}),
            request(3, "tools/call", name="pr", arguments={"repo": "demo/tool", "number": True}),
            request(4, "tools/call", name="check_patch", arguments={"action": "example"}),
            request(5, "tools/call", name="unknown", arguments={}),
            request(6, "unknown"), request(7, "ping"),
        ])
        self.assertEqual([r["error"]["code"] for r in replies if "error" in r],
                         [-32700, -32002, -32602, -32602, -32602, -32602, -32601])
        self.assertEqual(replies[-1]["result"], {})

    def test_tool_failure_is_distinct_from_protocol_failure(self):
        session = mcp_server.Session()
        session.handle(INITIALIZE)
        session.handle(READY)
        with patch("mcp_server.scan", side_effect=ScanError(429, "限流")):
            response = session.handle(request(3, "tools/call", name="scan", arguments={"repo": "demo/tool"}))
        self.assertTrue(response["result"]["isError"])
        self.assertEqual(response["result"]["content"][0]["text"], "限流")

    def test_read_tools_forward_only_declared_arguments(self):
        session = mcp_server.Session()
        session.handle(INITIALIZE)
        session.handle(READY)
        for name, fields in [("context", {"number": 1}), ("file", {"ref": "0" * 40, "path": "docs/file.md"}),
                             ("pr", {"number": 2})]:
            args = {"repo": "demo/tool", **fields}
            with patch("mcp_server.investigate", return_value={"ok": True}) as query:
                response = session.handle(request(4, "tools/call", name=name, arguments=args))
                query.assert_called_once_with(name, **args)
            self.assertEqual(json.loads(response["result"]["content"][0]["text"]), {"ok": True})

    def test_search_and_evidence_are_separate_read_only_calls(self):
        session = mcp_server.Session()
        session.handle(INITIALIZE)
        session.handle(READY)
        row = {"repo": "demo/tool", "number": 5}
        cases = [
            ("search", {"query": 'language:Python label:"good first issue"'}, {"issues": [{**row, "pending": True}]}),
            ("evidence", row, {**row, "language": "Python", "prs": [], "discussion": None}),
        ]
        for name, args, result in cases:
            with patch("mcp_server." + name, return_value=result) as query:
                reply = session.handle(request(2, "tools/call", name=name, arguments=args))
                self.assertEqual(json.loads(reply["result"]["content"][0]["text"]), result)
                invalid = session.handle(request(3, "tools/call", name=name, arguments={**args, "extra": 1}))
                self.assertEqual(invalid["error"]["code"], -32602)
                query.assert_called_once_with(**args)

    def test_bad_search_and_evidence_inputs_never_reach_github(self):
        session = mcp_server.Session()
        session.handle(INITIALIZE)
        session.handle(READY)
        with patch("github_search.GitHub.get") as get:
            for name, args in [("search", {"query": "is:pr"}), ("search", {"query": "x" * 257}),
                               ("evidence", {"repo": "a/..", "number": 3}),
                               ("evidence", {"repo": "demo/tool", "number": False})]:
                reply = session.handle(request(2, "tools/call", name=name, arguments=args))
                self.assertEqual(reply["error"]["code"], -32602)
            get.assert_not_called()


if __name__ == "__main__":
    unittest.main()
