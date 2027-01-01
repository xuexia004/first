"""Read-only feedback journeys in an isolated Edge profile."""
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from workflow_desktop import Workflow, ROOT, ORIGIN
from investigation import pull_request


class ReviewEdits(Workflow):
    """Use the GitHub mapping, with submitted_at as the review's only timestamp."""
    body = "Looks good."
    state = "COMMENTED"
    revision = 0

    def get(self, path):
        if path.endswith("/pulls/42"):
            return dict(number=42, title="Review PR 42", state="closed", comments=0, review_comments=0,
                        updated_at=f"2026-03-29T12:0{self.revision}:00Z"), False
        if "/pulls/42/reviews?" in path:
            return [dict(id=200, user=dict(login="reviewer", type="User"), author_association="MEMBER",
                         submitted_at="2026-03-29T12:00:00Z", state=self.state, body=self.body)], False
        assert "/comments?" in path, path
        return [], False

    def api(self, path, params):
        if path == "/api/pr":
            return pull_request(self, params["repo"], int(params["number"]), int(params["issue"]))
        return super().api(path, params)


class Feedback(Workflow):
    revision = 0
    incomplete = False

    def api(self, path, params):
        if path == "/api/feedback":
            return dict(items=[self.message(9, "Earlier discussion", "dev")], more=False)
        data = super().api(path, params)
        if path != "/api/pr":
            return data
        bot = dict(self.message(3, "Approval recommended", "review[bot]"), bot=True, state="COMMENTED")
        data.update(state="closed", comments=3, updatedAt="2026-03-04T12:15:00Z",
                    reviews=[dict(bot, submittedAt=bot["createdAt"], excerpt=bot["body"])])
        n = int(params.get("issue", 1))
        issue = [self.message(1, "Can you cover the timeout case?", "alice")]
        reply = [self.message(7, "Thanks for the fix! Landed on main with a co-author credit.", "maintainer")]
        if self.revision:
            reply.append(self.message(8, "Scheduled for the next release.", "maintainer"))
        review = [self.message(2, "Please add a regression test.", "alex") | {"state": "CHANGES_REQUESTED"}, bot]
        inline = [self.message(4, "Avoid retrying twice.", "alex") | {"path": "src/client.py", "line": 14},
                  self.message(5, "Updated the retry guard.", "coder") | {"path": "src/client.py", "line": 14, "parent": 4}]
        data["feedback"] = dict(issue=n, parts=dict(
            issue=dict(items=issue, more=True), reply=None if self.incomplete else dict(items=reply, more=False),
            review=dict(items=review, more=False), inline=dict(items=inline, more=False)))
        return data

    @staticmethod
    def message(n, body, login):
        at = f"2026-03-04T12:0{n}:00Z"
        return dict(id=n, author=login, bot=False, association="MEMBER", createdAt=at, updatedAt=at, body=body)


def begin(page, fixture):
    page.context.route("**/*", fixture)
    page.set_default_timeout(9000)
    page.goto(ORIGIN + "/")
    link_pr(page)


def link_pr(page):
    page.get_by_role("button", name="核实并进入工作区", exact=True).click()
    page.get_by_label("贡献步骤").get_by_role("button", name="PR 与跟进").click()
    page.get_by_label("PR 链接或编号").fill("42")
    page.get_by_role("button", name="关联 PR", exact=True).click()
    expect(page.locator(".pr-status")).to_have_text("已关闭")


def exercise_edits(page, fixture):
    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    begin(page, fixture)
    panel = page.get_by_role("region", name="回复与评审")
    expect(panel).to_contain_text(fixture.body)
    button("全部标为已读").click()
    expect(button("未读 0")).to_be_visible()
    fixture.revision += 1
    fixture.body = "Please also cover the timeout before merging."
    button("刷新状态").click()
    expect(panel).to_contain_text(fixture.body)
    expect(button("未读 1")).to_be_visible()
    button("贡献记录").click()
    expect(page.locator(".record-replies")).to_contain_text("1 未读")
    page.locator(".record-replies").click()
    button("未读 1").click()
    expect(panel.locator("article")).to_contain_text(fixture.body)
    button("全部标为已读").click()
    expect(button("未读 0")).to_be_visible()
    button("继续").click()
    page.reload()
    expect(panel).to_contain_text(fixture.body)
    expect(button("未读 0")).to_be_visible()
    fixture.revision += 1
    fixture.state = "CHANGES_REQUESTED"
    button("刷新状态").click()
    expect(panel).to_contain_text("要求修改")
    expect(button("未读 1")).to_be_visible()
    assert not fixture.unexpected, fixture.unexpected


def exercise_markdown(page, fixture):
    fixture.state = "CHANGES_REQUESTED"
    fixture.body = (
        'Keep this literal:\n\n```python\nmarker = "<!--"\n```\n\n'
        'Test `<details><!-- code --></details>`.\n\nDo not merge until the regression test passes.\n'
        '<!-- hidden -->\n\n<script>window.BAD = true</script>\n\n'
        '<details><summary>More</summary>\n\n<strong>Extra tests</strong></details>'
    )
    begin(page, fixture)
    panel = page.get_by_role("region", name="回复与评审")
    expect(panel.locator("pre code")).to_have_text('marker = "<!--"')
    expect(panel.locator("p code")).to_have_text("<details><!-- code --></details>")
    expect(panel).to_contain_text("Do not merge until the regression test passes.")
    expect(panel).not_to_contain_text("Extra tests")
    panel.get_by_role("button", name="展开全文").click()
    expect(panel).to_contain_text("Extra tests")
    expect(panel).not_to_contain_text("hidden")
    expect(panel.locator("script, details")).to_have_count(0)
    expect(panel.locator("p code")).to_have_text("<details><!-- code --></details>")
    expect(panel.locator(".feedback-full")).to_have_count(0)
    fixture.revision += 1
    fixture.body += "\n\n" + "x" * 12000
    page.get_by_role("button", name="刷新状态", exact=True).click()
    expect(panel.locator(".feedback-full")).to_contain_text("在 GitHub 阅读余下内容")
    panel.get_by_role("button", name="全部标为已读").click()
    expect(panel.get_by_role("button", name="未读 0")).to_be_visible()
    fixture.revision += 1
    fixture.body += "Updated requirement after the preview."
    page.get_by_role("button", name="刷新状态", exact=True).click()
    expect(panel.get_by_role("button", name="未读 1")).to_be_visible()
    assert not fixture.unexpected, fixture.unexpected


def exercise(page, fixture):
    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    begin(page, fixture)
    panel = page.get_by_role("region", name="回复与评审")
    expect(panel.locator("article")).to_have_count(6)
    expect(panel.locator("article").first).to_contain_text("Landed on main")
    expect(panel).to_contain_text("自动评审")
    expect(panel).to_contain_text("人工评审")
    expect(panel).to_contain_text("要求修改")
    expect(panel).to_contain_text("src/client.py:14")
    context = next(params for path, params in fixture.calls if path == "/api/pr")
    origin = "https://github.com/" + context["repo"]
    expect(panel.get_by_text("回复 @alex", exact=False)).to_have_attribute(
        "href", origin + "/pull/42#discussion_r4")
    expect(panel.locator(f'a[href="{origin}/issues/{context["issue"]}#issuecomment-1"]')).to_have_count(1)
    button("行内意见 2").click()
    expect(panel.locator("article")).to_have_count(2)
    button("本类标为已读").click()
    expect(button("未读 4")).to_be_visible()
    button("Issue 留言 1").click()
    button("继续加载Issue 留言").click()
    expect(panel).to_contain_text("Earlier discussion")
    button("全部 7").click()
    button("全部标为已读").click()
    expect(button("未读 0")).to_be_visible()
    page.get_by_label("维护者反馈与跟进备忘").fill("Do not replace this note.")
    fixture.incomplete = True
    button("刷新状态").click()
    expect(panel).to_contain_text("PR 回复暂时无法核实")
    expect(panel).to_contain_text("Landed on main")
    page.reload()
    expect(panel).to_contain_text("Landed on main")
    expect(button("未读 0")).to_be_visible()
    expect(page.get_by_label("维护者反馈与跟进备忘")).to_have_value("Do not replace this note.")
    fixture.incomplete = False
    fixture.revision = 1
    button("贡献记录").click()
    button("检查全部 PR 回复").click()
    expect(page.get_by_text("已核对 1 / 1 个 PR")).to_be_visible()
    expect(page.locator(".record-replies")).to_contain_text("1 未读")
    count = sum(1 for path, _ in fixture.calls if path == "/api/pr")
    page.locator(".record-replies").click()
    expect(panel).to_contain_text("Scheduled for the next release")
    button("未读 1").click()
    expect(panel.locator("article")).to_have_count(1)
    assert count == sum(1 for path, _ in fixture.calls if path == "/api/pr")
    button("全部标为已读").click()
    expect(button("未读 0")).to_be_visible()
    button("继续").click()
    expect(button("未读 0")).to_be_visible()
    button("解除关联").click()
    page.get_by_label("PR 链接或编号").fill("43")
    button("关联 PR").click()
    expect(button("未读 7")).to_be_visible()
    expect(panel.locator('a[href*="/pull/42"]')).to_have_count(0)
    assert not fixture.unexpected, fixture.unexpected


if __name__ == "__main__":
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "dist"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else "/usr/bin/chromium")
        try:
            options = dict(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
            exercise(browser.new_page(**options), Feedback(dist))
            print("PASS four channels, read markers, linked replies, reload, partial failure, batch and PR isolation")
            exercise_edits(browser.new_page(**options), ReviewEdits(dist))
            print("PASS submitted-only review edits, record and workspace counts, unread filter, reload and decision changes")
            exercise_markdown(browser.new_page(**options), ReviewEdits(dist))
            print("PASS fenced and inline literals, hidden comments, details, HTML safety, long feedback link and edits")
        finally:
            browser.close()
