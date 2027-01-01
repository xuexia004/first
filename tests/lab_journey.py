"""Offline editor, downloaded patch and review checks. Run tests/lab_journey.py [chromium] [dist]."""

import subprocess
import sys
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from tree_journey import ORIGIN, ROOT, SHA, Tree


class Document(Tree):
    def __init__(self, dist, name, text):
        super().__init__(dist)
        self.name, self.text = name, text

    def api(self, path, params):
        if path == "/api/tree":
            entry = dict(name=self.name, kind="file", size=len(self.text.encode()))
            return dict(branch="main", ref=SHA, path="", truncated=False, entries=[entry])
        if path == "/api/file":
            assert params["ref"] == SHA and params["path"] == self.name
            url = f"https://github.com/{params['repo']}/blob/{SHA}/{self.name}"
            return dict(path=self.name, content=self.text, url=url)
        return super().api(path, params)


def exercise(browser, dist, name, original, blocked=False):
    fixture = Document(dist, name, original)
    page = browser.new_page(locale="zh-CN", reduced_motion="reduce")
    page.route("**/*", fixture)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(10000)

    def button(label):
        return page.get_by_role("button", name=label, exact=True)

    def step(label):
        page.get_by_label("贡献步骤").get_by_role("button", name=label).click()

    page.goto(ORIGIN)
    page.locator(".issue").first.click()
    button("核实并进入工作区").click()
    for label in ("Issue 原文", "负责人和关联 PR", "近期讨论"):
        row = page.locator(".evidence").get_by_role("button", name=label)
        if row.get_attribute("aria-expanded") != "true":
            row.click()
        page.get_by_role("checkbox", name="我已核对 " + label).check()
    step("源码调查")
    button("浏览目录").click()
    button("文件 " + name).click()
    button("设为修改目标").click()
    page.get_by_label("调查结论与修改计划").fill("Change old to new.")
    step("复现与修改")
    editor = page.get_by_label("文件内容")
    editor.press("Control+Home")
    editor.press("x")
    editor.press("Backspace")
    expect(page.locator(".local-save")).to_have_text("已保存到本机")
    generate = button("生成补丁并检查")
    restored = page.locator(".patch-files strong").inner_text()
    disabled = generate.is_disabled()
    edited = original.replace("old", "new")
    editor.fill(edited.replace("\r\n", "\n"))
    generate.click()
    with page.expect_download() as saved:
        button("下载补丁").click()
    patch = saved.value.path().read_bytes()
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder, name)
        path.write_bytes(original.encode())
        subprocess.run(["git", "-c", "core.autocrlf=false", "apply", "-"], input=patch, cwd=folder, check=True)
        applied = path.read_bytes()
    step("回归验证")
    page.get_by_label("验证命令", exact=True).fill("Manual QA")
    page.get_by_role("textbox", name="修改前", exact=True).fill("old text")
    page.get_by_label("修改后或跳过原因").fill("new text")
    button("通过").click()
    step("PR 与跟进")
    review = page.get_by_role("checkbox", name="我已审阅改动、验证结果和 PR 内容")
    progress = page.locator(".flow-footer span").inner_text()
    enabled = review.is_enabled()
    page.close()
    print(f"{name} {original!r}: restored={restored}, applied={applied!r}, {progress}, review={enabled}")
    assert not errors and not fixture.unexpected, (errors, fixture.unexpected)
    assert restored.startswith("0 / 1") and disabled
    [submitted] = [body for path, body in fixture.calls if path == "/api/lab"]
    assert submitted["original"] == original and submitted["edited"] == edited
    changes = [line[:1] for line in patch.splitlines()[2:] if line.startswith((b"+", b"-"))]
    assert changes == [b"-", b"+"]
    assert applied == edited.encode()
    assert progress.startswith("3 / 4" if blocked else "4 / 4") and enabled != blocked


if __name__ == "__main__":
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "dist"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        try:
            exercise(browser, dist, "README.md", "Changes\n=======\n\nold text\n")
            exercise(browser, dist, "README.md", "Changes\n========\n\nold text\n")
            exercise(browser, dist, "README.rst", "Changes\n=======\n\nold text\n")
            exercise(browser, dist, "README.md", "<<<<<<< HEAD\nold text\n=======\nother\n>>>>>>> topic\n", True)
            exercise(browser, dist, "client.py", '\ufeffname = "old"\n')
            exercise(browser, dist, "client.py", 'name = "old"\n')
            exercise(browser, dist, "client.pyi", '\ufeffname = "old"\n')
            exercise(browser, dist, "client.py", 'name = \ufeff"old"\n', True)
            for first, third, last in (("\n", "\r\n", "\n"), ("\n", "\n", "\n"),
                                       ("\r\n", "\r\n", "\r\n"), ("\n", "\r\n", "")):
                exercise(browser, dist, "notes.txt", f"Line 1{first}Line 2{first}Line 3{third}old text{last}")
        finally:
            browser.close()
