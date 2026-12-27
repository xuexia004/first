"""Check the Ollama boundary without a model, network, or real environment settings."""

import json
import os
import unittest
from unittest.mock import patch

import assistant_local as assistant


class AssistantTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, CONTRIBLENS_OLLAMA_MODEL=" demo "))
        self.http = self.enterContext(patch.object(assistant, "HTTPConnection"))
        self.connection = self.http.return_value
        self.response = self.connection.getresponse.return_value
        self.response.status = 200
        self.issue = dict(title="修改超时", description="Change the default.", path="demo.py",
                          original="timeout = 1\nretries = 1\n")
        self.proposal = dict(find="timeout = 1", replace="timeout = 3", summary="Adjust timeout.")

    def reply(self, **changes):
        body = json.dumps({"response": json.dumps(self.proposal | changes)})
        self.response.read.return_value = body.encode()

    def test_unique_edit_and_loopback_only_request(self):
        self.reply()
        result = assistant.propose(self.issue | {"url": "https://example.invalid", "model": "other"})
        self.assertEqual(result, {"edited": "timeout = 3\nretries = 1\n", "summary": "Adjust timeout."})
        self.http.assert_called_once_with("127.0.0.1", 11434, timeout=75)
        call = self.connection.request.call_args
        self.assertEqual(call.args, ("POST", "/api/generate"))
        request = json.loads(call.kwargs["body"])
        self.assertEqual(request["model"], "demo")
        self.assertEqual(json.loads(request["prompt"]), self.issue)
        self.response.read.assert_called_once_with(512 * 1024)
        self.connection.close.assert_called_once()

    def test_disabled_or_invalid_requests_never_connect(self):
        with patch.dict(os.environ, CONTRIBLENS_OLLAMA_MODEL="  "):
            with self.assertRaises(ValueError):
                assistant.propose(self.issue)
        for payload in [[], {}, self.issue | {"path": None}, self.issue | {"original": ""},
                        self.issue | {"original": "x" * 24001}]:
            with self.assertRaises(ValueError):
                assistant.propose(payload)
        self.http.assert_not_called()

    def test_source_limit_and_bounded_description_and_summary(self):
        self.reply(find="x", replace="y" * 24000, summary="z" * 701)
        source = "x" + "a" * 23999
        result = assistant.propose(self.issue | {"original": source, "description": "图" * 3501})
        sent = json.loads(self.connection.request.call_args.kwargs["body"])
        self.assertEqual(json.loads(sent["prompt"])["description"], "图" * 3500)
        self.assertEqual(result["summary"], "z" * 700)
        self.assertEqual(result["edited"], "y" * 24000 + source[1:])

    def test_rejects_ambiguous_missing_unchanged_and_oversized_edits(self):
        for changes in [{"find": " = 1"}, {"find": ""}, {"find": "missing"}, {"replace": None},
                        {"replace": "timeout = 1"}, {"replace": "x" * 24001}, {"summary": {}}]:
            self.reply(**changes)
            with self.assertRaises(ValueError):
                assistant.propose(self.issue)

    def test_overlapping_matches_are_ambiguous(self):
        self.reply(find="aa", replace="b")
        with self.assertRaises(ValueError):
            assistant.propose(self.issue | {"original": "aaa"})

    def test_unreadable_or_incomplete_model_output(self):
        for raw in [b"not JSON", b"{}", b'{"response":"invalid"}', b'{"response":"{}"}']:
            self.response.read.return_value = raw
            with self.assertRaises(ValueError):
                assistant.propose(self.issue)
        self.assertEqual(self.connection.close.call_count, 4)

    def test_service_failures_close_the_connection(self):
        self.response.status = 503
        with self.assertRaises(ValueError):
            assistant.propose(self.issue)
        self.connection.request.side_effect = TimeoutError()
        with self.assertRaises(ValueError):
            assistant.propose(self.issue)
        self.assertEqual(self.connection.close.call_count, 2)
