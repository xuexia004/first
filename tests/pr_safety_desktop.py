"""Check the legacy draft and container regression paths without sending any PR."""
import hashlib
import json
from pathlib import Path
import sys
from threading import Thread
from http.server import ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server import Handler

MARKER = "PRIVATE-LOG-TEST-ONLY"
PATCH = "--- a/counter.py\n+++ b/counter.py\n@@ -1 +1 @@\n-len(values)\n+sum(values)\n"
REF = "a" * 40


def exercise(page, url):
    page.set_default_timeout(5000)
    page.goto(url + "?demo=1")
    page.locator(".issue").first.wait_for()
    note = dict(
        issue=dict(
            repo="demo/guide", number=32, title="Correct the sum", body="Add the values.",
            language="Python", labels=[], assignees=[], discussion=[], comments=0, prs=[],
            prCheck=dict(timeline="complete", open="complete"),
            updatedAt="2026-01-01T00:00:00Z", url="https://github.com/demo/guide/issues/32",
        ),
        verified=[0, 1, 2],
        work=dict(
            step=4, branch="main", ref=REF, path="counter.py", summary="Sum the list values.",
            original="len(values)\n", edited="sum(values)\n",
            check=dict(patch=PATCH, added=1, removed=1, checks=[dict(name="Check", passed=True, detail="ok")]),
            command="private " + MARKER, origin="manual", outcome="pass", before=MARKER, after=MARKER,
            pr=dict(fork="testing", body="Old test notes\n\n" + MARKER),
        ),
    )
    page.context.route("**/api/evidence?*", lambda route: route.fulfill(json=note["issue"]))
    page.context.route("https://github.com/**", lambda route: route.fulfill(body="Offline comparison page"))
    page.evaluate("""note => {
        localStorage.setItem('contriblens:v1:notes', JSON.stringify({'demo/guide#32': note}))
        history.replaceState(null, '', '#review/' + encodeURIComponent('demo/guide#32'))
    }""", note)
    page.reload()

    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def step(name):
        page.get_by_label("贡献步骤").get_by_role("button", name=name).click()

    body = page.get_by_label("说明与验证记录")
    approve = page.get_by_role("checkbox", name="我已审阅改动、验证结果和 PR 内容")
    compare = button("前往 GitHub 预填 PR")

    def public_body():
        expect(approve).not_to_be_checked()
        expect(compare).to_be_disabled()
        approve.check()
        with page.expect_popup() as popup:
            compare.click()
        popup.value.wait_for_url("https://github.com/**")
        link = urlsplit(popup.value.url)
        popup.value.close()
        assert link.hostname == "github.com"
        query = parse_qs(link.query)
        assert MARKER not in str(query)
        assert query["body"] == [body.input_value()]
        return query["body"][0]

    expect(approve).to_be_disabled()
    expect(button("复制正文")).to_be_disabled()
    assert MARKER not in body.input_value()
    button("采用最新草稿并保留旧稿").click()
    expect(page.locator(".pr-editor details")).to_contain_text("Old test notes")
    assert "Passed" in public_body()

    step("回归验证")
    report = dict(
        version=1, commit=REF, patchSha256=hashlib.sha256(PATCH.encode()).hexdigest(),
        command="python -m unittest " + MARKER,
        baseline=dict(passed=False, exitCode=1, output="Test failed in " + MARKER),
        result=dict(passed=True, exitCode=0, output="Test passed in " + MARKER),
    )
    page.get_by_label("回归记录文件").set_input_files(
        dict(name="regression.json", mimeType="application/json", buffer=json.dumps(report).encode())
    )
    expect(page.locator(".run-origin")).to_contain_text("容器记录")
    button("通过").click()
    expect(button("说明原因后跳过")).to_be_disabled()
    expect(page.locator(".run-origin")).to_contain_text("容器记录")
    step("PR 与跟进")
    clean = public_body()
    assert "Before: Exit 1" in clean and "After: Exit 0" in clean
    body.fill(clean + "\n\nReady for review.")
    expect(compare).to_be_disabled()

    step("回归验证")
    page.get_by_label("修改后或跳过原因").fill("Offline environment " + MARKER)
    button("说明原因后跳过").click()
    step("PR 与跟进")
    expect(page.get_by_role("status").filter(has_text="已同步最新验证")).to_be_visible()
    page.reload()
    page.get_by_text("对照新旧验证记录").click()
    versions = page.locator(".pr-editor details").filter(has_text="对照新旧验证记录")
    expect(versions.locator("pre").first).to_contain_text("Reported result: Passed")
    expect(versions.locator("pre").last).to_contain_text("Reported result: Skipped")
    latest = public_body()
    assert "Reported result: Skipped" in latest and "Passed" not in latest
    assert "Ready for review." in latest
    with page.expect_download() as download:
        button("导出记录").click()
    exported = download.value.path().read_text(encoding="utf-8")
    assert latest in exported and MARKER not in exported

    body.fill(latest + "\nReported result: Passed")
    expect(approve).to_be_disabled()
    expect(compare).to_be_disabled()
    body.fill("Custom verification and hand-written notes")
    step("回归验证")
    page.get_by_label("修改后或跳过原因").fill("Tests completed " + MARKER)
    button("通过").click()
    step("PR 与跟进")
    expect(approve).to_be_disabled()
    expect(button("复制正文")).to_be_disabled()
    expect(compare).to_be_disabled()
    button("采用最新草稿并保留旧稿").click()
    expect(page.locator(".pr-editor details")).to_contain_text("hand-written notes")
    assert "Reported result: Passed" in public_body()
    other = page.context.new_page()
    other.goto(page.url)
    other.get_by_label("贡献步骤").get_by_role("button", name="回归验证").click()
    other.get_by_label("修改后或跳过原因").fill("New verification in another tab")
    other.get_by_role("button", name="说明原因后跳过").click()
    expect(approve).to_be_disabled()
    expect(compare).to_be_disabled()
    expect(button("复制正文")).to_be_disabled()
    expect(button("导出记录")).to_be_disabled()
    other.close()
    print("PR safety passed: legacy recovery, re-confirmation, rebase, export, conflicts, decoded links, stale tab")


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, sync_playwright() as pw:
        Thread(target=server.serve_forever, daemon=True).start()
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        try:
            context = browser.new_context(viewport={"width": 1280, "height": 800})
            page = context.new_page()
            url = f"http://127.0.0.1:{server.server_port}/"
            page.context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(url)
                       and (not route.request.url.startswith(url + "api/") or route.request.url == url + "api/session") else route.abort())
            exercise(page, url)
        finally:
            browser.close()
            server.shutdown()
