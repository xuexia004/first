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


def respond(route):
    data = route.request.post_data_json
    last = data["messages"][-1]["content"]
    if last == "演练修复与验证":
        tool = "inspect_issue"
    elif last.startswith("候选项数据"):
        tool = ""
    elif last.startswith("工具返回的数据"):
        previous = data["messages"][-2]["content"]
        demo = any(item["content"] == "演练修复与验证" for item in data["messages"])
        tool = {"已调用 inspect_issue": "find_source", "已调用 find_source": "suggest_patch"}.get(previous, "") if demo else ""
    else:
        tool = TOOLS[last]
    assert not tool or tool in {t["name"] for t in data["tools"]}
    route.fulfill(json={"tool": tool, "text": "" if tool else last})
