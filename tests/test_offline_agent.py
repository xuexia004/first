"""Exercise model fixtures without relying on Pi's localized tool messages."""
import unittest

from offline_agent import REPAIR, next_tool


class OfflinePlannerTest(unittest.TestCase):
    def test_plan_uses_only_the_current_turn_and_offered_tools(self):
        messages = [{"role": "user", "content": "演练修复与验证"}]
        available = set(REPAIR) | {"check_patch"}
        for expected in REPAIR:
            self.assertEqual(next_tool(messages, available), expected)
            available.remove(expected)
            messages.extend([{"role": "assistant", "content": "status"},
                             {"role": "user", "content": "result"}])
        messages.append({"role": "user", "content": "检查已有工作"})
        self.assertEqual(next_tool(messages, set(REPAIR)), "inspect_issue")
        messages.extend([{"role": "assistant", "content": "status"},
                         {"role": "user", "content": "result"}])
        self.assertEqual(next_tool(messages, set(REPAIR[1:])), "")

    def test_missing_or_out_of_order_tool_fails_loudly(self):
        messages = [{"role": "user", "content": "演练修复与验证"}]
        with self.assertRaises(AssertionError):
            next_tool(messages, set(REPAIR[1:]))
        messages.extend([{"role": "assistant", "content": "status"},
                         {"role": "user", "content": "result"}])
        with self.assertRaises(AssertionError):
            next_tool(messages, {"inspect_issue", "suggest_patch"})
