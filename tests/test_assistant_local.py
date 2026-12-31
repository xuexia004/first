"""Check model dispatch without a network or real environment settings."""

import json
import os
import unittest
from unittest.mock import patch

import assistant_local as assistant


class AssistantTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, clear=True, GEMINI_API_KEY="gem-key", GEMINI_MODEL=" demo "))
        self.config = self.enterContext(patch.object(assistant, "CONFIG_FILE"))
        self.config.read_text.return_value = ""
        self.http = self.enterContext(patch.object(assistant, "HTTPSConnection"))
        self.connection = self.http.return_value
        self.response = self.connection.getresponse.return_value
        self.response.status = 200
        self.issue = dict(title="修改超时", description="Change the default.", path="demo.py",
                          original="timeout = 1\nretries = 1\n")
        self.proposal = dict(find="timeout = 1", replace="timeout = 3", summary="Adjust timeout.")

    def reply(self, **changes):
        message = {"content": json.dumps(self.proposal | changes)}
        body = json.dumps({"choices": [{"message": message, "finish_reason": "stop"}]})
        self.response.read.return_value = body.encode()

    def test_deepseek_checklist_extraction_does_not_affect_other_calls(self):
        with patch.dict(os.environ, DEEPSEEK_API_KEY="test-key"):
            self.reply()
            for extraction in [True, False]:
                assistant._completion({"provider": "deepseek"}, [], {}, extract=extraction)
                request = json.loads(self.connection.request.call_args.kwargs["body"])
                self.assertEqual(request.get("thinking"), {"type": "disabled"} if extraction else None)
            self.response.read.return_value = b'{"choices":[{"finish_reason":"length"}]}'
            with self.assertRaisesRegex(ValueError, "长度上限"):
                assistant._completion({"provider": "deepseek"}, [], {})

    def test_unique_edit_and_gemini_endpoint(self):
        self.reply()
        result = assistant.propose(self.issue | {"url": "https://example.invalid", "model": "other"})
        self.assertEqual(result, {"edited": "timeout = 3\nretries = 1\n", "summary": "Adjust timeout."})
        self.http.assert_called_once_with("generativelanguage.googleapis.com", None, timeout=75)
        call = self.connection.request.call_args
        self.assertEqual(call.args, ("POST", "/v1beta/openai/chat/completions"))
        self.assertEqual(call.kwargs["headers"]["Authorization"], "Bearer gem-key")
        request = json.loads(call.kwargs["body"])
        self.assertEqual(request["model"], "demo")
        self.assertEqual(json.loads(request["messages"][1]["content"]), self.issue)
        self.assertEqual(request["response_format"]["type"], "json_schema")
        self.response.read.assert_called_once_with(512 * 1024 + 1)
        self.connection.close.assert_called_once()

    def test_disabled_or_invalid_requests_never_connect(self):
        with patch.dict(os.environ, GEMINI_API_KEY="  "):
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
        self.assertEqual(json.loads(sent["messages"][1]["content"])["description"], "图" * 3500)
        self.assertEqual(result["summary"], "z" * 700)
        self.assertEqual(result["edited"], "y" * 24000 + source[1:])

    def test_rejects_ambiguous_missing_unchanged_and_oversized_edits(self):
        for changes in [{"find": " = 1"}, {"find": ""}, {"find": "missing"}, {"replace": None},
                        {"replace": "timeout = 1"}, {"replace": "x" * 24001}, {"summary": {}}]:
            self.reply(**changes)
            with self.assertRaises(ValueError):
                assistant.propose(self.issue)

    def test_response_timeout_is_actionable_and_does_not_replay_the_post(self):
        self.connection.getresponse.side_effect = TimeoutError()
        with self.assertRaisesRegex(ValueError, "Gemini 请求超时"):
            assistant.propose(self.issue)
        self.connection.request.assert_called_once()
        self.connection.close.assert_called_once()

    def test_overlapping_matches_are_ambiguous(self):
        self.reply(find="aa", replace="b")
        with self.assertRaises(ValueError):
            assistant.propose(self.issue | {"original": "aaa"})

    def test_unreadable_or_incomplete_model_output(self):
        cases = [b"not JSON", b"{}", b'{"choices":[]}', b'{"choices":[{"message":{"content":"{}"}}]}',
                 b'{"choices":[{"message":{"content":" "}}]}', b"x" * (512 * 1024 + 1)]
        for raw in cases:
            self.response.read.return_value = raw
            with self.assertRaises(ValueError):
                assistant.propose(self.issue)
        self.assertEqual(self.connection.close.call_count, len(cases))

    def test_reload_local_config_and_isolate_credentials(self):
        self.reply()
        self.assertEqual(len(assistant.capabilities()["providers"]), 1)
        self.config.read_text.return_value = """
        OPENAI_API_KEY = "oa-key"
        DEEPSEEK_API_KEY = "ds-key"
        CONTRIBLENS_LLM_API_KEY = "custom-key"
        CONTRIBLENS_LLM_MODEL = "vendor"
        CONTRIBLENS_LLM_BASE_URL = "https://gateway.example:8443/v1/"
        """
        info = assistant.capabilities()
        self.assertEqual([p["id"] for p in info["providers"]], ["gemini", "openai", "deepseek", "custom"])
        for hidden in ("gem-key", "oa-key", "ds-key", "custom-key", "gateway.example"):
            self.assertNotIn(hidden, str(info))
        with self.assertRaises(ValueError):
            assistant.propose(self.issue)
        for name, host, key, path in [
            ("openai", "api.openai.com", "oa-key", "/v1/chat/completions"),
            ("deepseek", "api.deepseek.com", "ds-key", "/chat/completions"),
            ("custom", "gateway.example", "custom-key", "/v1/chat/completions"),
        ]:
            assistant.propose(self.issue | {"provider": name})
            self.assertEqual(self.http.call_args.args[0], host)
            call = self.connection.request.call_args
            self.assertEqual(call.args[1], path)
            self.assertEqual(call.kwargs["headers"]["Authorization"], "Bearer " + key)
            if name != "openai":
                self.assertEqual(json.loads(call.kwargs["body"])["response_format"], {"type": "json_object"})
        with patch.dict(os.environ, CONTRIBLENS_LLM_DISABLED="1"):
            self.assertEqual(assistant.capabilities(), {"model": "", "providers": []})
            with self.assertRaises(ValueError):
                assistant.propose(self.issue | {"provider": "gemini"})

    def test_rejects_bad_config_and_truncation(self):
        self.config.read_text.return_value = 'GEMINI_API_KEY = "broken'
        with self.assertRaisesRegex(ValueError, "TOML"):
            assistant.capabilities()
        self.config.read_text.return_value = ""
        for url in ("http://test", "https://user:key@test", "https://test/?key=1", "https://test:bad/v1"):
            with patch.dict(os.environ, CONTRIBLENS_LLM_BASE_URL=url, CONTRIBLENS_LLM_API_KEY="secret",
                            CONTRIBLENS_LLM_MODEL="demo"), self.assertRaises(ValueError):
                assistant.propose(self.issue | {"provider": "custom"})
        self.http.assert_not_called()
        self.reply()
        self.response.read.return_value = self.response.read.return_value.replace(b'"stop"', b'"length"')
        with self.assertRaises(ValueError):
            assistant.propose(self.issue)

    def test_service_failures_close_the_connection(self):
        for status in (302, 401, 402, 403, 429, 503):
            self.response.status = status
            with self.assertRaises(ValueError) as exc:
                assistant.propose(self.issue)
            self.assertNotIn("gem-key", str(exc.exception))
        self.response.read.assert_not_called()
        self.connection.request.side_effect = TimeoutError()
        with self.assertRaises(ValueError):
            assistant.propose(self.issue)
        self.assertEqual(self.connection.close.call_count, 7)
