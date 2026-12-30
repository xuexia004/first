"""Offline model plans for UI tests only. Exercise the real client tools."""

TOOLS = {
    "帮我搜索 Python 文档 Issue": "search_issues",
    "起草英文留言": "draft_reply",
    "检查已有工作": "inspect_issue",
    "分析当前 Issue": "inspect_issue",
    "准备 PR 草稿": "prepare_pr",
    "调查相关源码": "find_source",
    "检查当前补丁": "check_patch",
    "跟进 PR #73": "track_pr",
    "下一步做什么": "next_step",
}


REPAIR = ("inspect_issue", "find_source", "suggest_patch")
PLANS = {question: (tool,) for question, tool in TOOLS.items()}
PLANS.update({"演练修复与验证": REPAIR, "全流程演练修复与验证": REPAIR})


def next_tool(messages, available):
    # A request includes older conversations. Only the most recent scripted
    # question starts a plan. Pi removes executed tools from the next offer.
    for index in reversed(range(len(messages))):
        message = messages[index]
        if message["role"] == "user" and message["content"] in PLANS:
            plan = PLANS[message["content"]]
            break
    else:
        raise AssertionError("Missing scripted user request")
    step = sum(item["role"] == "assistant" for item in messages[index + 1:])
    remaining = set(plan).intersection(available)
    assert step <= len(plan) and remaining == set(plan[step:]), (plan, step, available)
    return plan[step] if step < len(plan) else ""


def respond(route):
    data = route.request.post_data_json
    last = data["messages"][-1]["content"]
    tool = next_tool(data["messages"], {t["name"] for t in data["tools"]})
    route.fulfill(json={"tool": tool, "text": "" if tool else last})
