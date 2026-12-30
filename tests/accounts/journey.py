"""Desktop journey against the local OAuth test provider, real Pi and the sync API."""

import json
import re
from pathlib import Path
from time import monotonic

from playwright.sync_api import expect

GUEST_DRAFT = "Guest notes on the example for #164."
ALICE_DRAFT = "I can document the session read timeout separately from the connection timeout."
BOB_DRAFT = "I will review the proposed timeout examples."
ALICE_MEMO = "已在演示环境核对两种超时的说明。"
SECOND_MEMO = "第二台设备已复核跟进记录。"
QUESTION = "请核对这条 Issue 的负责人、关联 PR 和讨论，建议如何参与？"
ANSWER = (
    "演示 #218 暂未指派负责人，也未发现关联 PR。"
    "讨论要求区分会话读取超时和 HTTP 连接超时。"
    "请先核对三项证据，再演练文档补丁。内置检查无法验证真实 SDK 的行为。"
)


def completion(payload, messages, schema):
    """Test-only API reply. Require Pi's actual inspect_issue result."""
    assert payload["provider"] == "openai"
    snapshot = json.loads(messages[1]["content"].split("\n", 1)[1])
    issue = json.loads(snapshot["workspace"])["issue"]
    assert issue["demo"] and issue["number"] == 218
    last = messages[-1]["content"]
    offered = schema["properties"]["tool"]["enum"]
    if last == "演练修复与验证":
        assert "suggest_patch" in offered and "check_patch" in offered
        return {"tool": "suggest_patch", "text": ""}
    if last in (QUESTION, "分析当前 Issue"):
        assert "inspect_issue" in offered
        result = {"tool": "inspect_issue", "text": ""}
    else:
        assert "inspect_issue" not in offered and messages[-2]["role"] == "assistant"
        assert "负责人 · 暂未指派" in last and "关联 PR · 暂未发现" in last
        assert "session read timeout" in last and "HTTP connection timeout" in last
        result = {"tool": "", "text": ANSWER}
    return result


def button(scope, label):
    return scope.get_by_role("button", name=label, exact=True)


def account(page):
    return button(page, "个人空间")


def start(page, url):
    # The OAuth redirect opens a fresh home feed. Keep these account tests offline.
    page.route("**/api/news?*", lambda route: route.fulfill(json={"items": [], "sources": []}))
    page.route("**/api/discover**", lambda route: route.fulfill(status=503, json={"error": "offline"}))
    page.goto(url.rstrip("/") + "/?demo=1")
    expect(account(page)).to_be_visible()


def space(page, section="个人资料"):
    panel = page.locator("main.personal")
    if not panel.is_visible():
        account(page).click()
    button(panel, section).click()
    return panel


def leave_space(page):
    panel = page.locator("main.personal")
    button(panel, "返回").click()
    expect(panel).not_to_be_visible()


def open_issue(page, number):
    button(page, "发现 Issue").first.click()
    demo = button(page, "演示练习").first
    if demo.is_visible():
        demo.click()
    page.get_by_label("搜索 Issue", exact=True).fill(f"#{number}")
    page.get_by_role("button", name=re.compile(r"^(进入贡献工作区|继续处理 · )")).click()
    expect(page.locator(".backbar")).to_contain_text(f"#{number}")


def draft(page, text):
    button(page, "编辑").click()
    page.get_by_label("编辑英文草稿").fill(text)
    button(page, "完成").click()
    expect(page.locator(".draft-body")).to_have_text(text)


def preferences(page, *, typescript, toggle=False):
    panel = space(page, "推荐偏好")
    item = button(panel, "TypeScript")
    expect(item).to_have_attribute("aria-pressed", "true" if typescript else "false")
    if toggle:
        item.click()
        button(panel, "保存偏好").click()
    leave_space(page)


def pi(page):
    panel = page.locator('aside[aria-label="Pi 助手"]')
    if not panel.is_visible():
        button(page, "Pi Agent 助手").click()
    expect(panel).to_be_visible()
    return panel


def contribute(page, output):
    open_issue(page, 218)
    button(page.locator(".backbar"), "收藏 Issue").click()
    panel = pi(page)
    panel.get_by_label("助手模式").select_option("openai")
    question = panel.get_by_label("向 Pi 提问", exact=True)
    question.fill(QUESTION)
    question.press("Enter")
    expect(panel.locator(".pi-answer").last).to_have_text(ANSWER)
    expect(page.locator(".progress")).to_contain_text("0 / 3")
    page.screenshot(path=output / "alice-pi.png", full_page=True)

    for index in range(3):
        item = page.locator(".disclosure").nth(index)
        if item.get_attribute("aria-expanded") != "true":
            item.click()
        page.locator("main").get_by_role("checkbox").check()
    expect(page.locator(".progress")).to_contain_text("3 / 3")
    draft(page, ALICE_DRAFT)

    question.fill("演练修复与验证")
    question.press("Enter")
    expect(panel).to_contain_text("DemoClient(timeout=60)")
    expect(page.locator(".flow-footer")).to_contain_text("1 / 4")
    button(panel, "采纳补丁并查看验证").click()
    expect(page.locator("main .result")).to_have_text("已通过")
    expect(page.locator("main .diff")).to_contain_text("DemoClient(timeout=60)")
    expect(page.locator(".flow-footer")).to_contain_text("4 / 4")
    button(panel, "关闭助手").click()
    page.locator(".flow button").last.click()
    submit = button(page, "模拟提交 PR")
    expect(submit).to_be_disabled()
    page.get_by_role("checkbox", name="我已审阅改动、验证结果和 PR 内容").check()
    submit.click()
    page.get_by_label("模拟 PR 状态").select_option("merged")
    page.get_by_label("维护者反馈与跟进备忘").fill(ALICE_MEMO)
    expect(page.locator(".pr-status")).to_have_text("模拟 · 已合并")
    with page.expect_download() as download:
        button(page, "导出记录").click()
    report = output / "alice-218.md"
    download.value.save_as(report)
    contents = report.read_text(encoding="utf-8")
    assert ALICE_DRAFT in contents and "#1218" in contents and ALICE_MEMO in contents


def records(page, count):
    button(page, "贡献记录").click()
    expect(page.get_by_role("heading", name="贡献记录")).to_be_visible()
    expect(page.locator(".record")).to_have_count(count)
    return page.locator(".record")


def resume(page, number):
    row = records(page, 1)
    expect(row).to_contain_text(f"#{number}")
    button(row, "继续").click()
    expect(page.locator(".backbar")).to_contain_text(f"#{number}")


def login(page, url, name):
    button(space(page), "GitHub 登录").click()
    page.wait_for_url(url + "/fake/github**")
    button(page, name).click()
    expect(account(page)).to_contain_text("已同步", timeout=15000)
    response = page.context.request.get(url + "/api/session")
    assert response.ok
    session = response.json()
    assert session["user"]["login"] == name.lower()
    return {"X-CSRF-Token": session["csrf"]}


def logout(page):
    button(space(page, "账户与同步"), "退出登录").click()
    expect(account(page)).to_contain_text("游客模式", timeout=15000)


def sync(page):
    panel = space(page, "账户与同步")
    with page.expect_response(lambda r: r.url.endswith("/api/sync") and r.request.method == "GET"):
        button(panel, "立即同步").click()
    expect(account(page)).to_contain_text("已同步", timeout=15000)
    leave_space(page)


def stored(page, url, headers, *, wait_for=None):
    """Check the server's view via the same cookie jar as this browser."""
    deadline = monotonic() + 15
    while True:
        response = page.context.request.get(url + "/api/sync", headers=headers)
        assert response.ok
        rows = [r for r in response.json()["records"] if r["value"] is not None]
        if not wait_for or wait_for in json.dumps(rows, ensure_ascii=False):
            expect(account(page)).to_contain_text("已同步", timeout=15000)
            return rows
        assert monotonic() < deadline, "Server did not receive the expected edit"
        page.wait_for_timeout(150)


def exercise(browser, url, output: Path):
    """Use two independent browser profiles, plus a different account on the first."""
    output.mkdir(parents=True, exist_ok=True)
    url = url.rstrip("/")
    errors = []

    def desktop():
        page = browser.new_page(viewport={"width": 1520, "height": 1000}, reduced_motion="reduce")
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.set_default_timeout(15000)
        return page

    first, second = desktop(), desktop()
    try:
        start(first, url)
        open_issue(first, 164)
        draft(first, GUEST_DRAFT)
        first.reload()
        expect(first.locator(".draft-body")).to_have_text(GUEST_DRAFT)

        alice = login(first, url, "Alice")
        assert not any(r["kind"] == "note" for r in stored(first, url, alice))
        preferences(first, typescript=True, toggle=True)
        contribute(first, output)
        rows = stored(first, url, alice, wait_for=ALICE_MEMO)
        # Conversation sync is opt-in. The guest draft and raw patch must stay local.
        assert not any(row["kind"] == "conversation" for row in rows)
        assert GUEST_DRAFT not in json.dumps(rows)
        assert "+client = DemoClient(timeout=60)" not in json.dumps(rows)
        note, = [r["value"] for r in rows if r["kind"] == "note"]
        assert note["draft"] == ALICE_DRAFT and note["saved"]
        assert not {"original", "edited", "check", "outcome", "command", "output"} & note["work"].keys()
        first.screenshot(path=output / "alice-merged.png", full_page=True)
        records(first, 1)

        start(second, url)
        alice_other = login(second, url, "Alice")
        preferences(second, typescript=False)
        resume(second, 218)
        expect(second.locator(".pr-status")).to_have_text("模拟 · 已合并")
        # The other device has no local files or checks. Its PR cannot inherit a pass.
        expect(second.locator(".flow-footer")).to_contain_text("1 / 4")
        expect(second.get_by_role("checkbox", name="我已审阅改动、验证结果和 PR 内容")).to_be_disabled()
        memo = second.get_by_label("维护者反馈与跟进备忘")
        expect(memo).to_have_value(ALICE_MEMO)
        memo.fill(SECOND_MEMO)
        stored(second, url, alice_other, wait_for=SECOND_MEMO)
        second.locator(".flow button").first.click()
        expect(second.locator(".draft-body")).to_have_text(ALICE_DRAFT)
        expect(second.locator(".progress")).to_contain_text("3 / 3")
        expect(button(second.locator(".backbar"), "取消收藏")).to_be_visible()
        stored(second, url, alice_other)
        second.screenshot(path=output / "alice-other-device.png", full_page=True)

        first.bring_to_front()
        sync(first)
        resume(first, 218)
        first.locator(".flow button").last.click()
        expect(first.get_by_label("维护者反馈与跟进备忘")).to_have_value(SECOND_MEMO)
        expect(first.locator(".flow-footer")).to_contain_text("4 / 4")

        logout(first)
        resume(first, 164)
        expect(first.locator(".draft-body")).to_have_text(GUEST_DRAFT)
        first.screenshot(path=output / "guest.png", full_page=True)
        bob = login(first, url, "Bob")
        assert all(r["kind"] == "profile" for r in stored(first, url, bob))
        preferences(first, typescript=True)
        records(first, 0)
        first.screenshot(path=output / "bob-empty.png", full_page=True)
        open_issue(first, 218)
        expect(first.locator(".draft-body")).not_to_have_text(ALICE_DRAFT)
        expect(first.locator(".progress")).to_contain_text("0 / 3")
        expect(button(first.locator(".backbar"), "收藏 Issue")).to_be_visible()
        expect(pi(first).get_by_text(ANSWER, exact=True)).to_have_count(0)
        draft(first, BOB_DRAFT)
        bob_rows = stored(first, url, bob, wait_for=BOB_DRAFT)
        assert ALICE_DRAFT not in json.dumps(bob_rows) and GUEST_DRAFT not in json.dumps(bob_rows)
        first.screenshot(path=output / "bob.png", full_page=True)

        second.reload()
        second.locator(".flow button").first.click()
        expect(second.locator(".draft-body")).to_have_text(ALICE_DRAFT)
        assert BOB_DRAFT not in json.dumps(stored(second, url, alice_other))
        logout(first)
        resume(first, 164)
        expect(first.locator(".draft-body")).to_have_text(GUEST_DRAFT)
        assert not errors, errors
    finally:
        first.context.close()
        second.context.close()
