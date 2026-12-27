import unittest
from unittest.mock import patch

import scout


class ScoutTests(unittest.TestCase):
    @patch("scout.scan")
    def test_links_and_untrusted_titles(self, scan):
        scan.return_value = {
            "scannedAt": "2026-01-02T03:04:05Z",
            "issues": [
                {"number": 42, "title": "Title`\n[click](https://example.org)\u202e\n# Heading",
                 "assignees": [], "prs": None, "url": "https://example.org/not-an-issue"},
                {"number": 43, "title": "登录失败", "assignees": ["alice"], "prs": [{"number": 44}]},
            ],
        }
        report = scout.summary("demo/tool")
        scan.assert_called_once_with("demo/tool")
        self.assertIn("[#42](https://github.com/demo/tool/issues/42)", report)
        self.assertNotIn("not-an-issue", report)
        self.assertIn("`Title' [click](https://example.org) # Heading` · 暂未指派 · 关联 PR 未能核实", report)
        self.assertIn("`登录失败` · 1 位负责人 · 1 个关联 PR", report)

    @patch("scout.scan")
    def test_invalid_repo_rejected_before_request(self, scan):
        with self.assertRaises(scout.ScanError):
            scout.summary("demo/tool)\n# Heading")
        scan.assert_not_called()

    @patch("scout.scan")
    def test_empty_scan_is_not_rate_limit(self, scan):
        scan.return_value = {"scannedAt": "2026-01-02T03:04:05Z", "issues": []}
        self.assertIn("0 条开放 Issue", scout.summary("demo/tool"))
        scan.side_effect = scout.ScanError(429, "限流")
        with patch("sys.argv", ["scout.py", "--", "demo/tool"]), patch("sys.stderr"):
            with self.assertRaises(SystemExit) as exc:
                scout.main()
        self.assertEqual(exc.exception.code, 1)


if __name__ == "__main__":
    unittest.main()
