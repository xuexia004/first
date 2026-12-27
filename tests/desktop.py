"""Optional offline browser regression check against the built application."""

from http.server import ThreadingHTTPServer
from pathlib import Path
import sys
from threading import Thread

from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server import DIST, Handler


def exercise(page, url):
    page.set_default_timeout(6000)
    page.goto(url + "/?demo=1")
    expect(page.locator(".tabs b")).to_have_text(["40", "2", "12"])
    expect(page.locator(".total b")).to_have_text("75")
    expect(page.locator(".wide")).to_be_in_viewport(ratio=1)
    page.get_by_label("选择仓库").select_option(label="MCP Python SDK")
    expect(page.locator(".tabs b")).to_have_text(["35", "1", "2"])
    page.locator(".issue").last.press("ArrowDown")
    expect(page.locator(".issue").first).to_be_focused()
    selected = page.locator(".detail h2").inner_text()
    page.keyboard.press("Enter")
    expect(page.locator(".review h1")).to_have_text(selected)
    active = page.get_by_role("button", name="进行中", exact=True)
    expect(active).to_have_attribute("aria-current", "page")
    page.go_back()
    expect(page.locator(".detail h2")).to_have_text(selected)
    page.go_forward()
    expect(page.locator(".review h1")).to_have_text(selected)
    page.get_by_role("checkbox").check()
    page.get_by_role("button", name="编辑", exact=True).click()
    text = "I'd like to check the scope of this issue before starting."
    page.locator("textarea").fill(text)
    page.get_by_role("button", name="完成", exact=True).click()
    page.reload()
    expect(page.locator(".draft-body")).to_have_text(text)
    expect(page.locator(".progress")).to_contain_text("1 / 3")
    page.get_by_role("button", name="复制草稿").click()
    expect(page.get_by_role("button", name="已复制")).to_be_visible()
    assert page.evaluate("navigator.clipboard.readText()") == text
    page.get_by_role("button", name="返回列表").click()
    expect(page.locator(".detail h2")).to_have_text(selected)
    expect(page.locator(".tabs b")).to_have_text(["35", "1", "2"])
    active.click()
    expect(page.locator(".task-row")).to_contain_text(selected)
    page.get_by_role("button", name="继续", exact=True).click()
    expect(page.locator(".draft-body")).to_have_text(text)
    page.get_by_role("button", name="发现 Issue", exact=True).click()
    expect(page.locator(".detail h2")).to_have_text(selected)
    expect(page.locator(".tabs b")).to_have_text(["35", "1", "2"])


def exercise_contribution(page):
    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def step(name):
        page.get_by_label("贡献步骤").get_by_role("button", name=name).click()

    page.get_by_label("搜索 Issue").fill("#218")
    expect(page.locator(".detail h2")).to_have_text("Document client timeout defaults")
    button("进入贡献工作区").click()
    expect(page.locator(".backbar")).to_contain_text("#218")
    for title, evidence in [
        ("Issue 原文", "default timeout"),
        ("负责人和关联 PR", "暂未指派"),
        ("近期讨论", "HTTP connection timeout"),
    ]:
        source = page.locator(".evidence").get_by_role("button", name=title)
        if source.get_attribute("aria-expanded") != "true":
            source.click()
        expect(page.locator(".read-source")).to_contain_text(evidence)
        page.get_by_role("checkbox", name="我已核对 " + title).check()
    expect(page.locator(".progress")).to_contain_text("3 / 3")

    step("源码调查")
    button("载入演示文件").click()
    expect(page.locator(".code-caption")).to_have_text("docs/client.md")
    expect(page.locator(".source-lines")).to_contain_text("DemoClient()")
    step("复现与修改")
    button("运行原文检查").click()
    expect(page.locator(".log.before")).to_contain_text("缺少示例约定的默认值说明")
    generate = button("生成补丁并检查")
    expect(generate).to_be_disabled()
    button("采用示例修改").click()
    editor = page.get_by_label("文件内容")
    assert "DemoClient(timeout=60)" in editor.input_value()
    generate.click()
    expect(page.locator(".diff")).to_contain_text("+client = DemoClient(timeout=60)")
    step("回归验证")
    expect(page.locator(".result")).to_have_text("已通过")
    expect(page.locator(".log.before")).to_contain_text("缺少")
    expect(page.locator(".log.pass")).to_contain_text("已找到默认 30 秒的说明和覆盖示例")
    expect(page.locator(".flow-footer")).to_contain_text("4 / 4")

    step("PR 与跟进")
    body = page.get_by_label("说明与验证记录")
    assert "Related to #218" in body.input_value()
    assert "Reported result: Passed" in body.input_value()
    approval = page.get_by_role("checkbox", name="我已审阅改动、验证结果和 PR 内容")
    submit = button("模拟提交 PR")
    expect(submit).to_be_disabled()
    approval.check()
    expect(submit).to_be_enabled()
    body.fill(body.input_value() + "\n\nReady for review.")
    expect(approval).not_to_be_checked()
    expect(submit).to_be_disabled()
    approval.check()
    submit.click()
    expect(page.locator(".pr-record")).to_contain_text("演示 #1218")
    expect(page.locator(".pr-status")).to_have_text("模拟 · 待评审")
    page.get_by_label("模拟 PR 状态").select_option("merged")
    memo = page.get_by_label("维护者反馈与跟进备忘")
    memo.fill("已合并，后续核对文档链接。")
    page.reload()
    expect(page.locator(".pr-status")).to_have_text("模拟 · 已合并")
    expect(memo).to_have_value("已合并，后续核对文档链接。")
    expect(approval).not_to_be_checked()

    with page.expect_download() as download:
        button("导出记录").click()
    report = download.value.path().read_text(encoding="utf-8")
    assert "模拟 #1218 · 已合并" in report and "Ready for review." in report
    assert "+client = DemoClient(timeout=60)" in report and memo.input_value() in report

    step("复现与修改")
    editor.fill(editor.input_value().replace("timeout=60", "timeout=30"))
    expect(page.locator(".flow-footer")).to_contain_text("2 / 4")
    step("回归验证")
    expect(page.get_by_text("先完成修改并生成补丁")).to_be_visible()
    step("PR 与跟进")
    expect(approval).to_be_disabled()
    expect(page.get_by_text("待完成验证")).to_be_visible()
    expect(memo).to_have_value("已合并，后续核对文档链接。")


if __name__ == "__main__":
    if not (DIST / "index.html").is_file():
        raise SystemExit("Run npm run build first.")
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, sync_playwright() as pw:
        Thread(target=server.serve_forever, daemon=True).start()
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        try:
            page = browser.new_page(
                viewport={"width": 1280, "height": 800}, permissions=["clipboard-read", "clipboard-write"]
            )
            url = f"http://127.0.0.1:{server.server_port}"
            blocked = []

            def offline_only(route):
                target = route.request.url
                if not target.startswith(url + "/") or (
                    target.startswith(url + "/api/") and target not in (url + "/api/lab", url + "/api/session")
                ):
                    blocked.append(target)
                    route.abort()
                else:
                    route.continue_()

            page.context.route("**/*", offline_only)
            exercise(page, url)
            exercise_contribution(page)
            assert not blocked, f"Unexpected requests during demo: {blocked}"
            print("Desktop workflow passed")
        finally:
            browser.close()
            server.shutdown()
