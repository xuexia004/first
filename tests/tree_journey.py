"""Offline Chromium regression. Run tests/tree_journey.py [chromium] [dist] [screenshots]."""

import sys
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from feed_desktop import Offline, ORIGIN

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from lab import run_lab


SHA = "a" * 40
SOURCE = "".join(f"line_{n} = {n}\n" for n in range(1, 405))


class Tree(Offline):
    fail_path = None

    def __call__(self, route):
        request = route.request
        if request.method == "POST" and request.url == ORIGIN + "/api/lab":
            body = request.post_data_json
            self.calls.append(("/api/lab", body))
            if body["path"] == self.fail_path:
                return route.fulfill(status=503, json={"error": "第二个文件检查失败"})
            return route.fulfill(json=run_lab(body))
        return super().__call__(route)

    def api(self, path, params):
        if path == "/api/assistant":
            return {"model": ""}
        if path == "/api/tree":
            folder = params.get("path", "")
            entries = [
                {"kind": "dir", "name": "src"},
                {"kind": "file", "name": "README.md", "size": 5},
                {"kind": "file", "name": "large.dat", "size": 200000},
                {"kind": "symlink", "name": "alias"},
                {"kind": "submodule", "name": "external"},
            ] if not folder else [
                {"kind": "file", "name": "trace.py", "size": len(SOURCE)},
                {"kind": "file", "name": "client.py", "size": 36},
            ]
            return dict(branch="main", ref=SHA, path=folder, truncated=not folder, entries=entries)
        if path == "/api/context":
            return dict(branch="main", ref=params.get("ref") or "b" * 40, paths=["README.md"], truncated=True, guide=None)
        if path == "/api/file":
            repo, name, ref = params["repo"], params["path"], params["ref"]
            contents = SOURCE if name == "src/trace.py" else "Hello"
            return dict(path=name, content=contents, url=f"https://github.com/{repo}/blob/{ref}/{name}")
        return super().api(path, params)


def exercise(browser, dist, width, output):
    fixture = Tree(dist)
    page = browser.new_page(viewport={"width": width, "height": 900}, locale="zh-CN", reduced_motion="reduce")
    page.route("**/*", fixture)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(10000)

    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def step(name):
        page.get_by_label("贡献步骤").get_by_role("button", name=name).click()

    def trees():
        return [params for path, params in fixture.calls if path == "/api/tree"]

    page.goto(ORIGIN)
    page.locator(".issue").first.click()
    button("核实并进入工作区").click()
    step("源码调查")
    assert not trees()
    button("浏览目录").click()
    expect(button("文件 large.dat · 超过 100 KiB")).to_be_disabled()
    expect(button("文件 alias · 符号链接")).to_be_disabled()
    expect(button("文件 external · 子模块")).to_be_disabled()
    expect(page.locator(".tree-browser")).to_contain_text("目录未完整列出")
    assert len(trees()) == 1 and not trees()[0].get("ref")
    assert not any(path in ("/api/file", "/api/context") for path, _ in fixture.calls)
    button("打开目录 src").click()
    search = page.get_by_label("筛选当前目录")
    expect(button("文件 trace.py")).to_be_visible()
    search.fill("TRAC")
    expect(button("文件 client.py")).to_have_count(0)
    search.fill("")
    button("文件 trace.py").click()
    expect(page.locator(".source-lines")).to_contain_text("line_1 = 1")
    expect(page.locator(".source-lines > div")).to_have_count(400)
    assert page.evaluate("document.body.scrollWidth <= innerWidth")
    if output:
        page.screenshot(path=output / f"tree-{width}.png", full_page=True)
    find = page.get_by_label("在文件中查找")
    find.fill("LINE_40")
    expect(page.locator(".source-lines .highlight-line")).to_contain_text("line_40 =")
    button("下一个匹配行").click()
    expect(page.locator(".source-lines .highlight-line")).to_contain_text("line_400 =")
    find.press("Enter")
    expect(page.locator(".source-lines .highlight-line")).to_contain_text("line_401 =")
    find.press("Shift+Enter")
    expect(page.locator(".source-lines .highlight-line")).to_contain_text("line_400 =")
    find.fill("")
    page.locator(".tree-pages").get_by_text("下一页").click()
    button("选中第 402 行").click()
    expect(page.locator(".source-lines .highlight-line")).to_contain_text("line_402")
    assert page.locator(".stage-panel header a").get_attribute("href").endswith(f"/{SHA}/src/trace.py#L402")
    button("设为修改目标").click()
    summary = page.get_by_label("调查结论与修改计划")
    summary.fill("Keep my summary")
    button("根目录").click()
    expect(button("打开目录 src")).to_be_visible()
    assert len(trees()) == 2 and trees()[1]["ref"] == SHA
    step("复现与修改")
    page.get_by_label("文件内容").fill("LOCAL EDIT")
    step("源码调查")
    page.route("**/api/context?*", lambda route: route.fulfill(status=503, json={"error": "offline"}), times=1)
    button("查找相关源码").click()
    expect(page.get_by_role("status").filter(has_text="已打开提交")).to_contain_text(SHA[:12])
    expect(button("打开目录 src")).to_be_visible()
    assert trees()[-1]["ref"] == SHA
    count = len(trees())
    page.route("**/api/context?*", lambda route: route.fulfill(status=429, headers={"Retry-After": "72"},
                                                             json={"error": "limited"}), times=1)
    button("查找相关源码").click()
    expect(page.get_by_role("alert").filter(has_text="GitHub 请求受限")).to_be_visible()
    assert len(trees()) == count
    button("查找相关源码").click()
    expect(page.locator(".paths")).to_contain_text("README.md")
    assert [params["ref"] for path, params in fixture.calls if path == "/api/context"][-1] == SHA
    button("浏览目录").click()
    button("文件 README.md").click()
    assert trees()[-1]["ref"] == SHA
    expect(page.locator(".source-lines")).to_have_text("1Hello")
    button("设为修改目标").click()
    expect(button("确认更换文件")).to_be_visible()
    button("取消").click()
    expect(summary).to_have_value("Keep my summary")
    step("复现与修改")
    expect(page.get_by_label("文件内容")).to_have_value("LOCAL EDIT")
    step("源码调查")
    button("浏览目录").click()
    button("文件 README.md").click()
    button("设为修改目标").click()
    button("确认更换文件").click()
    expect(summary).to_have_value("")
    step("复现与修改")
    editor = page.get_by_label("文件内容")
    expect(editor).to_have_value("Hello")
    editor.fill("Document tracing\n")
    if width == 1440:
        button("生成补丁并检查").click()
        expect(page.locator(".diff")).to_contain_text("+Document tracing")
        step("回归验证")
        page.get_by_label("验证命令", exact=True).fill("python -m unittest")
        page.get_by_role("textbox", name="修改前", exact=True).fill("Missing docs")
        page.get_by_label("修改后或跳过原因").fill("Updated docs")
        button("通过").click()
        page.get_by_label("公开验证摘要").fill("Documentation check passed.")
        step("复现与修改")
    button("添加或查看文件").click()
    summary.fill("Keep trace IDs in the client and document them.")
    button("浏览目录").click()
    button("打开目录 src").click()
    button("文件 trace.py").click()
    button("保留改动并添加文件").click()
    expect(summary).to_have_value("Keep trace IDs in the client and document them.")
    step("复现与修改")
    expect(page.locator(".patch-files")).to_contain_text("1 / 2")
    expect(editor).to_have_value(SOURCE)
    if width == 1440:
        button("Pi Agent 助手").click()
        field = page.get_by_label("向 Pi 提问")
        field.fill("检查当前补丁")
        field.press("Enter")
        button("查看验证记录").click()
        if button("关闭助手").is_visible():
            button("关闭助手").click()
        for reload in (False, True):
            if reload:
                step("复现与修改")
                expect(page.locator(".local-save")).to_have_text("已保存到本机")
                page.reload()
                step("回归验证")
            expect(page.locator("main .result")).to_have_text("已通过")
            expect(page.get_by_role("textbox", name="修改前", exact=True)).to_have_value("Missing docs")
            expect(page.get_by_label("修改后或跳过原因")).to_have_value("Updated docs")
            expect(page.get_by_label("公开验证摘要")).to_have_value("Documentation check passed.")
        calls = [body for path, body in fixture.calls if path == "/api/lab"]
        assert len(calls) == 2 and calls[0] == calls[1]
        step("复现与修改")
    edited = SOURCE.replace("line_402 = 402", "line_402 = 42")
    saved_state = page.locator(".local-save")
    expect(saved_state).to_have_text("已保存到本机")
    # Hold the same lock as another tab, then make two edits during the wait.
    page.evaluate("""() => new Promise(ready => {
      navigator.locks.request('contriblens:notes', () => new Promise(release => {
        window.resumeSave = release
        ready()
      }))
    })""")
    editor.fill(edited + "# intermediate")
    editor.fill(edited)
    expect(page.locator(".patch-files")).to_contain_text("2 / 2")
    expect(saved_state).to_contain_text("保存中")
    assert page.evaluate("!window.dispatchEvent(new Event('beforeunload', {cancelable:true}))")
    page.evaluate("window.resumeSave()")
    expect(saved_state).to_have_text("已保存到本机")
    page.reload()
    expect(editor).to_have_value(edited)
    tabs = page.locator(".patch-paths button")
    tabs.filter(has_text="README.md").click()
    expect(editor).to_have_value("Document tracing\n")
    tabs.filter(has_text="src/trace.py").click()
    expect(editor).to_have_value(edited)
    assert page.evaluate("document.body.scrollWidth <= innerWidth")
    # An interrupted second check must not leave the first diff ready to publish.
    start = len(fixture.calls)
    fixture.fail_path = "src/trace.py"
    check = button("生成补丁并检查")
    download = button("下载补丁")
    check.click()
    expect(page.get_by_text("第二个文件检查失败", exact=True).first).to_be_visible()
    expect(download).to_have_count(0)
    fixture.fail_path = None
    check.click()
    expect(page.locator(".diff")).to_contain_text("+line_402 = 42")
    with page.expect_download() as saved:
        download.click()
    patch = saved.value.path().read_text(encoding="utf-8")
    calls = [body for path, body in fixture.calls[start:] if path == "/api/lab"]
    assert [body["path"] for body in calls] == ["README.md", "src/trace.py"] * 2
    assert patch == "".join(run_lab(body)["patch"] for body in calls[-2:])
    assert "+Document tracing\n--- a/src/trace.py\n" in patch
    step("PR 与跟进")
    body = page.get_by_label("说明与验证记录").input_value()
    assert "Files: README.md, src/trace.py" in body and "Base commit: " + SHA in body
    step("复现与修改")
    tabs.filter(has_text="README.md").click()
    expect(download).to_be_visible()
    editor.fill("Hello")
    expect(download).to_have_count(0)
    check.click()
    expect(page.locator(".diff")).to_contain_text("src/trace.py")
    expect(page.locator(".diff")).not_to_contain_text("README.md")
    assert len([path for path, _ in fixture.calls[start:] if path == "/api/lab"]) == 5
    # A pending removal belongs to the active file and cannot travel between tabs.
    remove = button("移出当前文件")
    confirm = button("确认移出")
    remove.click()
    expect(confirm).to_be_visible()
    tabs.filter(has_text="src/trace.py").click()
    expect(confirm).to_have_count(0)
    tabs.filter(has_text="README.md").click()
    editor.fill("Updated tracing docs\n")
    check.click()
    expect(download).to_be_visible()
    remove.click()
    button("取消").click()
    expect(download).to_be_visible()
    remove.click()
    confirm.click()
    expect(download).to_have_count(0)
    expect(remove).to_have_count(0)
    expect(editor).to_have_value(edited)
    expect(saved_state).to_have_text("已保存到本机")
    page.reload()
    expect(page.locator(".patch-files")).to_contain_text("1 / 1")
    expect(editor).to_have_value(edited)
    assert all(q["ref"] == SHA for path, q in fixture.calls if path == "/api/file")
    assert not errors and not fixture.unexpected, (errors, fixture.unexpected)
    page.close()
    print(f"PASS {width}px pinned directories, pagination, line links, replacement and multi-file patches")


if __name__ == "__main__":
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "dist"
    output = Path(sys.argv[3]) if len(sys.argv) > 3 else None
    if output:
        output.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        try:
            for width in (1440, 390):
                exercise(browser, dist, width, output)
        finally:
            browser.close()
