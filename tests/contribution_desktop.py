"""Offline desktop regression for contribution rules across discovery, task export and PR review."""
import json
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from workflow_desktop import Workflow, ORIGIN, ROOT

SHA = "a" * 40


class GuideFlow(Workflow):
    attempts = 0

    def api(self, path, params):
        if path == "/api/related-prs":
            return {"items": [], "incomplete": False}
        if path != "/api/contributing":
            return super().api(path, params)
        self.attempts += 1
        repo = params["repo"]
        ref = params.get("ref", SHA)
        if self.attempts == 1:
            return dict(repo=repo, ref=ref, files=[], status="missing")
        assert params.get("refresh") == "1", params
        files = []
        for kind, name, text in [
            ("guide", "CONTRIBUTING.rst", "Review\n\nPurely agentic contributions are not accepted.\n\n"
             "Credit AI tools via attribution.\n\nRun tests with tox.\n"),
            ("template", ".github/PULL_REQUEST_TEMPLATE.md", "Include a changelog entry.\n"),
        ]:
            files.append(dict(kind=kind, path=name, content=text, truncated=False, sha="f" * 40,
                              url=f"https://github.com/{repo}/blob/{ref}/{name}"))
        return dict(repo=repo, ref=ref, status="ready", files=files)


def exercise(page, fixture):
    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    page.context.route("**/*", fixture)
    page.goto(ORIGIN + "/")
    guide = page.get_by_role("region", name="仓库贡献要求")
    expect(guide).to_be_visible()
    assert fixture.attempts == 0
    guide.locator(".policy-switch").click()
    expect(guide).to_contain_text("未发现指南")
    button("重新读取").click()
    expect(guide).to_contain_text("人工审阅")
    expect(guide).to_contain_text("署名")
    assert guide.locator("details a").first.get_attribute("href").endswith(f"{SHA}/CONTRIBUTING.rst#L3")
    guide.locator(".policy-switch").click()
    button("核实并进入工作区").click()
    expect(guide).to_contain_text("人工审阅")
    for heading in ("Issue 原文", "负责人和关联 PR", "近期讨论"):
        row = page.locator(".evidence-list .disclosure").filter(has_text=heading)
        if row.get_attribute("aria-expanded") != "true":
            row.click()
        page.locator(".evidence input").check()
    steps = page.get_by_label("贡献步骤")
    steps.get_by_role("button", name="源码调查").click()
    button("准备任务包").click()
    button("生成 Codex 任务包").click()
    with page.expect_download() as event:
        button("下载任务包").click()
    task = json.loads(event.value.path().read_text(encoding="utf-8"))
    assert task["baseSha"] == SHA
    assert task["contribution"]["status"] == "ready"
    assert "PULL_REQUEST_TEMPLATE.md" in task["prompt"] and "署名" in task["prompt"]
    assert "Credit AI tools" not in task["prompt"]
    steps.get_by_role("button", name="PR 与跟进").click()
    expect(guide).to_contain_text("提交前核对贡献要求")
    guide.locator(".policy-switch").click()
    expect(guide).to_contain_text("变更记录")
    assert fixture.attempts == 2 and not fixture.unexpected, fixture.unexpected
    print("PASS explicit guide lookup, missing, refresh, pinned source links, task download, PR review")


if __name__ == "__main__":
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "dist"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        try:
            exercise(browser.new_page(viewport={"width": 1440, "height": 900}, reduced_motion="reduce"), GuideFlow(dist))
        finally:
            browser.close()
