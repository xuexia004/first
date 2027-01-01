"""Offline regressions for the Markdown returned by the GitHub feedback API."""
import unittest
from unittest.mock import Mock

import investigation


class FeedbackMarkdown(unittest.TestCase):
    def item(self, body, source="review"):
        when = "2026-03-29T12:00:00Z"
        row = dict(id=200, created_at=when, submitted_at=when, state="CHANGES_REQUESTED", path="test.py", body=body)
        client = Mock(last_pages={})
        client.get.return_value = [row], False
        part = investigation.feedback_page(client, "demo/tool", 42, source, 1)
        return part["items"][0]

    def test_fenced_and_inline_literals_survive_for_every_source(self):
        samples = [
            '```python\nmarker = "<!--"\n```',
            '~~~~html\r\n<!-- example -->\r\n~~~\r\n<!--\r\n~~~~~',
            '````md\n```\n<!-- example -->\n```\n````',
            'Compare `<!--` and `<!-- comment -->`.',
            'Test ``a ` <!-- <details> <strong> b``.',
            '1. ~~~html\n   <!--\n   ~~~',
            '> ```html\n> <!--\n> ```',
            'Unmatched ` before a fence\n```text\n`\n<!--\n```',
            '    marker = "<!--"',
        ]
        for source in investigation.FEEDBACK_PATHS:
            for sample in samples:
                with self.subTest(source=source, sample=sample):
                    visible = sample + "\n\nDo not merge until the regression test passes."
                    self.assertEqual(self.item(visible, source)["body"], visible)
                    body = "<!-- metadata -->\n" + visible + "\n<!-- hide\nthis too -->"
                    item = self.item(body, source)
                    self.assertEqual(item["body"], visible)
                    self.assertFalse(item["truncated"])

    def test_only_code_protects_comments(self):
        self.assertEqual(self.item("Before\n<!-- `example`\n\nhidden -->\nAfter")["body"], "Before\n\nAfter")
        self.assertEqual(self.item("An unmatched ` here <!-- hidden -->")["body"], "An unmatched ` here")
        self.assertEqual(self.item("Visible <!-- until end")["body"], "Visible")
        self.assertEqual(self.item("<!-- hidden -->OK")["body"], "OK")
        self.assertEqual(self.item("[plain]<!-- hide -->(/path)")["body"], "[plain] (/path)")

    def test_review_excerpt_retains_literals_before_real_details(self):
        client = Mock()
        row = dict(id=1, state="COMMENTED", submitted_at="2026-03-29T12:00:00Z",
                   body="Use `<!-- a -->` and `<details>` here.\n<!-- secret -->\n<details>Notes</details>")
        client.get.return_value = [row], False
        review, = investigation.recent_reviews(client, "demo/tool", 42)
        self.assertEqual(review["excerpt"], "Use `<!-- a -->` and `<details>` here.")

    def test_limit_applies_to_visible_markdown(self):
        prefix = "Use `<!--` to reproduce.\n"
        body = prefix.ljust(12000, "x")
        full = self.item("<!--" + "x" * 12001 + "-->" + body)
        self.assertEqual((full["body"], full["truncated"]), (body, False))
        long = self.item(body + "!")
        self.assertEqual((long["body"], long["truncated"]), (body, True))
        self.assertEqual(long["tailHash"], self.item(body + "!<!-- hidden -->")["tailHash"])
        self.assertNotEqual(long["tailHash"], self.item(body + "?")["tailHash"])
