"""Offline Chromium regression for evidence freshness, local tests and PR ownership.

Run after building with python tests/workflow_desktop.py [chromium] [dist].
"""

from pathlib import Path
import sys
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from feed_desktop import Offline, ORIGIN, UPDATED

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from lab import run_lab


class Workflow(Offline):
    assigned = False
    unavailable = False
    linked = False

    def __call__(self, route):
        request = route.request
        if request.url.startswith(ORIGIN + "/api/evidence?") and (self.unavailable or self.closed):
            return route.fulfill(status=409 if self.closed else 503, json={"error": "无法核实当前 Issue"})
        if request.url == ORIGIN + "/api/lab":
            return route.fulfill(json=run_lab(request.post_data_json))
        if request.url == ORIGIN + "/api/assistant":
            return route.fulfill(json={"model": "Offline model"})
        if request.url == ORIGIN + "/api/pr-draft":
            data = request.post_data_json
            assert "LOCAL_TEST_OUTPUT" not in str(data)
            if data["mode"] == "compose":
                assert set(data) == {"provider", "title", "path", "summary", "mode"}
                assert data["summary"] == "客户端重试一次。"
                return route.fulfill(json={"title": "Retry once", "summary": "Retry once in the client.",
                                           "titleZh": "重试一次", "summaryZh": "只在客户端重试一次。"})
            assert set(data) == {"provider", "title", "body", "mode"}
            assert "One attempt only." in data["body"]
            return route.fulfill(json={"titleZh": "重试一次", "bodyZh": "手写内容仅尝试一次。"})
        return super().__call__(route)

    def api(self, path, params):
        repo = params.get("repo")
        ref = "a" * 40
        if path == "/api/context":
            return dict(branch="main", ref=ref, paths=["client.py"], truncated=False, guide=None)
        if path == "/api/file":
            return dict(path="client.py", content="def retry():\n    return 0\n",
                        url=f"https://github.com/{repo}/blob/{ref}/client.py")
        if path == "/api/pr":
            number = int(params.get("number"))
            return dict(number=number, title=f"Review PR {number}", url=f"https://github.com/{repo}/pull/{number}",
                        state="open", updatedAt=UPDATED, comments=1)
        result = super().api(path, params)
        if path in ("/api/evidence", "/api/issue-status"):
            result.update(body="Retry fails in client.py.", comments=0)
            if not self.linked:
                result.update(prs=[], events=[])
            if self.assigned:
                result.update(assignees=["alice"], updatedAt="2026-03-03T01:00:00Z")
        return result


def exercise(p, fixture):
    def button(name):
        return p.get_by_role("button", name=name, exact=True)

    def step(name):
        p.get_by_label("贡献步骤").get_by_role("button", name=name).click()

    def confirm_evidence():
        for heading in ("Issue 原文", "负责人和关联 PR", "近期讨论"):
            row = p.locator(".evidence-list .disclosure").filter(has_text=heading)
            if row.get_attribute("aria-expanded") != "true":
                row.click()
            if heading == "负责人和关联 PR":
                link = urlsplit(p.locator(".related-pulls a").get_attribute("href"))
                assert link.hostname == "github.com" and link.path.endswith("/pulls")
                assert parse_qs(link.query)["q"][0].endswith(" in:title,body,comments")
                button("按关键词查找").click()
                p.get_by_label("相关 PR 关键词").fill("retry client.py")
                lookup = urlsplit(p.get_by_role("link", name="搜索开放 PR").get_attribute("href"))
                assert lookup.path == link.path and lookup.hostname == "github.com"
                assert parse_qs(lookup.query)["q"] == ['is:pr is:open "retry" "client.py" in:title,body']
                button("按关键词查找").click()
            p.locator(".evidence input").check()
        expect(p.locator(".progress")).to_contain_text("3 / 3")

    def export():
        with p.expect_download() as download:
            button("导出记录").click()
        return download.value.path().read_text(encoding="utf-8")

    def ask(text):
        if not pi.is_visible():
            button("Pi Agent 助手").click()
        field = pi.get_by_label("向 Pi 提问")
        field.fill(text)
        field.press("Enter")

    p.context.route("**/*", fixture)
    p.context.route("https://github.com/**", lambda route: route.fulfill(body="Offline comparison page"))
    p.set_default_timeout(15000)
    p.goto(ORIGIN + "/")
    pi = p.locator(".pi-shell")
    approval = p.get_by_role("checkbox", name="我已审阅改动、验证结果和 PR 内容")

    def assert_linked():
        expect(p.locator(".pr-record")).to_contain_text("Review PR 72")
        expect(approval).to_have_count(0)
        expect(button("前往 GitHub 预填 PR")).to_have_count(0)

    # A pending issue requires a successful lookup before a Pi write can be acknowledged.
    fixture.unavailable = True
    button("核实并进入工作区").wait_for()
    ask("准备 PR 草稿")
    button("查看 PR 草稿").click()
    expect(p.locator(".toast")).to_contain_text("无法核实当前 Issue")
    expect(pi).not_to_contain_text("已应用到本地工作区")
    expect(p.locator(".workspace")).to_have_count(0)
    fixture.unavailable = False
    button("关闭助手").click()
    button("核实并进入工作区").click()
    confirm_evidence()
    ask("调查相关源码")
    button("选用此文件").click()
    p.get_by_label("调查结论与修改计划").fill("客户端重试一次。")
    step("复现与修改")
    p.get_by_label("复现或验证命令").fill("pytest tests/test_client.py")
    p.get_by_label("修改前的现象").fill("Missing retry")
    p.get_by_label("文件内容").fill("def retry():\n    return 1\n")
    ask("检查当前补丁")
    button("查看验证记录").click()
    after = p.get_by_label("修改后或跳过原因")
    marker = "LOCAL_TEST_OUTPUT"
    after.fill(marker)
    button("通过").click()
    expect(p.locator(".flow-footer")).to_contain_text("4 / 4")
    step("复现与修改")
    p.get_by_label("修改前的现象").press_sequentially(" corrected")
    expect(p.locator(".flow-footer")).to_contain_text("3 / 4")
    p.reload()
    step("回归验证")
    expect(p.locator(".result")).to_contain_text("待验证")
    p.get_by_text("上次验证记录 · 仅本机保留").click()
    button("恢复上次记录").click()
    expect(after).to_have_value(marker)
    expect(p.get_by_role("textbox", name="修改前", exact=True)).to_have_value("Missing retry")
    expect(p.locator(".result")).to_contain_text("待验证")
    assert "Reported result: Passed" not in export()
    button("通过").click()
    ask("准备 PR 草稿")
    expect(pi.locator(".pi-preview").first).to_contain_text("Retry once in the client.")
    expect(pi.locator(".pi-preview").first).not_to_contain_text("重试")
    expect(pi.locator(".pi-preview").last).to_contain_text("只在客户端重试一次。")
    button("查看 PR 草稿").click()
    step("PR 与跟进")
    translation = p.get_by_role("region", name="中文对照")
    expect(translation).to_contain_text("只在客户端重试一次。")
    expect(translation).to_contain_text("记录的结果为通过")
    p.reload()
    expect(translation).to_contain_text("只在客户端重试一次。")
    body = p.get_by_label("说明与验证记录")
    edited = body.input_value() + "\n\nOne attempt only."
    body.fill(edited)
    expect(translation).not_to_contain_text("只在客户端重试一次。")
    button("更新中文对照").click()
    expect(translation).to_contain_text("手写内容仅尝试一次。")
    expect(body).to_have_value(edited)
    assert "手写内容仅尝试一次。" not in export()
    p.get_by_label("Fork 用户名").fill("fixture")
    approval.check()
    compare = button("前往 GitHub 预填 PR")
    # A second contributor opens a PR between approval and opening GitHub.
    fixture.linked = True
    with p.expect_popup() as stopped:
        compare.click()
    expect(p.locator(".flow-footer")).to_contain_text("3 / 4")
    expect(approval).to_be_disabled()
    expect(compare).to_be_disabled()
    expect(body).to_have_value(edited)
    expect(p.locator(".pr-layout")).to_contain_text("已发现关联 PR #72")
    assert stopped.value.is_closed()
    expect(p.locator(".pr-side")).to_contain_text("待核对 Issue")
    button("返回核对 Issue 和关联 PR").click()
    confirm_evidence()
    step("PR 与跟进")
    approval.check()
    with p.expect_popup() as popup:
        compare.click()
    popup.value.wait_for_url("https://github.com/**")
    assert popup.value.evaluate("window.opener === null")
    params = parse_qs(urlsplit(popup.value.url).query)
    popup.value.close()
    assert params["title"] == ["Retry once"] and params["body"] == [edited]
    assert "重试" not in str(params) and "手写内容" not in str(params)
    # A reopened PR page also checks the current evidence, even before approval.
    fixture.unavailable = True
    p.reload()
    expect(p.locator(".workspace")).to_contain_text("证据刷新失败")
    expect(approval).to_be_disabled()
    expect(body).to_have_value(edited)
    expect(p.locator(".flow-footer")).to_contain_text("3 / 4")
    fixture.unavailable = False
    step("核对与沟通")
    button("刷新证据").click()
    confirm_evidence()
    step("PR 与跟进")
    expect(approval).to_be_enabled()
    draft_status = p.locator(".pr-editor .pr-heading > span")
    expect(draft_status).to_have_text("未关联 PR")
    p.get_by_label("PR 链接或编号").fill("72")
    button("关联 PR").click()
    expect(p.locator(".pr-record")).to_contain_text("Review PR 72")
    expect(draft_status).to_have_text("已关联 #72 · 待评审")
    memo = p.get_by_label("维护者反馈与跟进备忘")
    memo.fill("For 72 only")
    ask("跟进 PR #73")
    button("在工作区跟进").click()
    expect(pi).to_contain_text("从 #72 切换到 #73")
    expect(memo).to_have_value("For 72 only")
    pi.get_by_role("button", name="确认替换").click()
    expect(memo).to_have_value("")
    memo.fill("For 73 only")
    report = export()
    assert "For 73 only" in report and "For 72 only" not in report and marker not in report
    p.reload()
    expect(draft_status).to_have_text("已关联 #73 · 待评审")
    button("解除关联").click()
    expect(draft_status).to_have_text("未关联 PR")
    p.get_by_label("PR 链接或编号").fill("72")
    button("关联 PR").click()
    expect(memo).to_have_value("For 72 only")
    report = export()
    assert "For 73 only" not in report and "For 72 only" in report

    step("核对与沟通")
    expect(p.locator(".thread-header")).to_contain_text("开放中")
    fixture.assigned = True
    button("刷新动态").click()
    expect(p.locator(".progress")).to_contain_text("0 / 3")
    expect(p.locator(".evidence input")).to_be_disabled()
    ask("分析当前 Issue")
    expect(pi.locator(".pi-answer").last).to_contain_text("@alice")
    step("PR 与跟进")
    assert_linked()
    expect(button("导出记录")).to_be_disabled()
    # The review card is present but disabled only on an unlinked, stale issue.
    button("解除关联").click()
    expect(approval).to_be_visible()
    expect(approval).to_be_disabled()
    expect(compare).to_be_disabled()
    p.get_by_label("PR 链接或编号").fill("72")
    button("关联 PR").click()
    assert_linked()
    expect(memo).to_have_value("For 72 only")
    step("核对与沟通")
    button("刷新证据").click()
    confirm_evidence()
    expect(p.locator(".flow-footer")).to_contain_text("4 / 4")
    fixture.closed = True
    button("刷新证据").click()  # 409 without a simultaneous timeline response.
    expect(p.locator(".progress")).to_contain_text("0 / 3")
    expect(button("导出记录")).to_be_disabled()
    button("进行中").click()
    button("追踪最新状态").click()
    expect(p.locator(".task-row")).to_contain_text("已关闭")
    button("继续").click()
    step("PR 与跟进")
    p.reload()
    expect(p.locator(".workspace")).to_contain_text("这条 Issue 已关闭")
    assert_linked()
    expect(button("复制正文")).to_be_disabled()
    expect(button("导出记录")).to_be_disabled()
    assert not fixture.unexpected, fixture.unexpected


if __name__ == "__main__":
    expect.set_options(timeout=15000)
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "dist"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else "/usr/bin/chromium")
        try:
            exercise(browser.new_page(viewport={"width": 1620, "height": 940}, reduced_motion="reduce"), Workflow(dist))
            print("Offline workflow passed: Pi, recovery, PR ownership, status changes, 409 and exports")
        finally:
            browser.close()
