"""Optional Chromium checks for Pi. Model APIs and GitHub stay offline."""

from http.server import ThreadingHTTPServer
from pathlib import Path
import sys
from threading import Thread
from urllib.parse import parse_qs, quote, urlsplit

from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server import DIST, Handler


def panel(page):
    aside = page.locator('aside[aria-label="Pi 助手"]')
    if not aside.is_visible():
        page.get_by_role("button", name="Pi Agent 助手", exact=True).click()
    expect(aside).to_be_visible()
    return aside


def ask(aside, question):
    box = aside.get_by_label("向 Pi 提问", exact=True)
    expect(aside.get_by_label("助手模式")).to_be_visible()
    box.fill(question)
    box.press("Enter")


def open_demo(page, number):
    page.get_by_label("搜索 Issue", exact=True).fill(f"#{number}")
    page.get_by_role("button", name="进入贡献工作区", exact=True).click()
    expect(page.locator(".backbar")).to_contain_text(f"#{number}")
    return panel(page)


def assert_preview_only(page):
    # Preview is read-only. No patch, staged file or evidence sign-off yet.
    expect(page.locator(".flow-footer")).to_contain_text("0 / 4")
    note = page.evaluate("""() => new Promise((resolve, reject) => {
        const open = indexedDB.open('contriblens:tasks')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
            const db = open.result
            const list = db.transaction('notes').objectStore('notes').getAll()
            list.onsuccess = () => { db.close(); resolve(list.result.find(n => n.issue.number === 218)) }
        }
    })""")
    assert not note.get("verified")
    assert not any(note["work"].get(k) for k in ("path", "edited", "check", "outcome"))


def planned_repair(page, url):
    """Use the real Pi client and lab. Choose tools by turn, independent of prompt wording."""
    sequence = ["inspect_issue", "find_source", "suggest_patch"]
    calls, actions, patches = [], [], []

    def plan(route):
        available = {tool["name"] for tool in route.request.post_data_json["tools"]}
        assert not available.intersection(calls), (calls, available)
        tool = sequence[len(calls)]
        assert tool in available, (tool, available)
        calls.append(tool)
        route.fulfill(json={"tool": tool, "text": ""})

    def observe(request):
        if request.url == url + "/api/lab":
            actions.append(request.post_data_json["action"])

    page.route("**/api/agent", plan)
    page.on("request", observe)
    page.goto(url + "/?demo=1")
    aside = open_demo(page, 218)
    for question in ("演练修复与验证", "全流程演练修复与验证"):
        calls.clear()
        actions.clear()
        ask(aside, question)
        expect(aside.get_by_role("button", name="采纳补丁并查看验证")).to_be_visible()
        expect(aside.locator(".pi-preview")).to_contain_text("DemoClient(timeout=60)")
        patches.append(aside.locator(".pi-preview").inner_text())
        assert calls == sequence and actions == ["example", "check"], (calls, actions)
        assert_preview_only(page)
    assert patches[0] == patches[1]


def demo(page, url):
    page.goto(url + "/?demo=1")
    aside = open_demo(page, 218)
    ask(aside, "演练修复与验证")
    expect(aside).to_contain_text("DemoClient(timeout=60)")
    assert_preview_only(page)
    page.get_by_role("checkbox", name="我已核对 Issue 原文").check()
    page.get_by_role("button", name="保存草稿", exact=True).click()
    aside.get_by_role("button", name="采纳补丁并查看验证").click()
    expect(page.locator("main .result")).to_have_text("已通过")
    expect(page.locator("main .diff")).to_contain_text("DemoClient(timeout=60)")
    expect(page.locator("main .diff")).to_contain_text("HTTP connection timeout")
    expect(page.locator(".flow-footer")).to_contain_text("3 / 4")

    question = "下一步做什么"
    ask(aside, question)
    # Exclude shortcut buttons even if a label coincides with the question.
    message = aside.get_by_text(question, exact=True).and_(aside.locator(":not(button)"))
    expect(message).to_be_visible()
    page.reload()
    expect(page.locator("main .result")).to_have_text("已通过")
    panel(page)
    expect(message).to_be_visible()
    page.goto(url + "/?demo=1")
    open_demo(page, 164)
    expect(message).to_have_count(0)
    expect(aside.locator(".pi-apply")).to_have_count(0)
    expect(page.locator(".flow-footer")).to_contain_text("0 / 4")
    aside.get_by_role("button", name="切换到modelcontextprotocol/python-sdk#218").click()
    expect(message).to_be_visible()
    expect(page.locator("main .result")).to_have_text("已通过")


def api_models(page, url):
    turns = []
    def chat(route):
        turns.append(route.request.post_data_json)
        if len(turns) == 1:
            route.fulfill(json={"tool": "inspect_issue", "text": ""})
        else:
            route.fulfill(json={"tool": "", "text": "模拟模型已核对证据"})

    page.route("**/api/assistant", lambda route: route.fulfill(json={"model": "test-model", "providers": [
        {"id": "gemini", "label": "Gemini", "model": "test-model"},
        {"id": "openai", "label": "OpenAI", "model": "other-model"},
    ]}))
    page.route("**/api/agent", chat)
    page.goto(url + "/?demo=1")
    aside = panel(page)
    field = aside.get_by_label("向 Pi 提问")
    field.fill("未发送")
    aside.get_by_label("助手模式").select_option("openai")
    aside.evaluate("el => { window.panelBefore = el }")
    page.locator("main .issue").nth(1).click()
    assert aside.evaluate("el => el === window.panelBefore")
    expect(field).to_have_value("未发送")
    expect(aside.get_by_label("助手模式")).to_have_value("openai")
    field.fill("")
    aside.get_by_label("助手模式").select_option("gemini")

    page.goto(url + "/?demo=1")
    aside = open_demo(page, 218)
    picker = aside.get_by_label("助手模式")
    expect(picker).to_have_value("gemini")
    picker.select_option("gemini")
    expect(aside.locator(".pi-info, .pi-choices, .pi-quick")).to_have_count(0)
    ask(aside, "请结合当前 Issue 的具体内容，概括它适合我吗？")
    expect(aside).to_contain_text("模拟模型已核对证据")
    first, second = turns
    assert first["provider"] == second["provider"] == "gemini"
    picker.select_option("openai")
    ask(aside, "请简要总结。")
    expect(aside.locator(".pi-answer")).to_have_count(2)
    assert turns[-1]["provider"] == "openai"
    assert "inspect_issue" in {tool["name"] for tool in first["tools"]}
    assert len(second["messages"]) > len(first["messages"])
    assert second["messages"][-1]["content"].strip()
    expect(page.locator(".progress")).to_contain_text("0 / 3")


def mock_public_info(page, url, repo, issue):
    # Intercept just the public repository and timeline for this issue.
    name = quote(repo, safe="")
    page.route(url + "/api/repository?repo=" + name, lambda route: route.fulfill(json={
        "repo": repo, "description": "Offline test repository", "language": "Python",
        "url": "https://github.com/" + repo, "stars": 5, "forks": 2, "openIssues": 1,
        "updatedAt": "2026-01-01T00:00:00Z", "license": "MIT", "topics": [],
        "archived": False, "defaultBranch": "main",
    }))
    number = issue["number"]
    timeline = f"{url}/api/issue-status?repo={name}&number={number}&page=1"
    page.route(timeline, lambda route: route.fulfill(json={
        "repo": repo, "number": number, "title": issue["title"], "body": issue["body"],
        "url": f"https://github.com/{repo}/issues/{number}", "state": "open", "author": "test-author",
        "createdAt": "2025-11-10T00:00:00Z", "updatedAt": issue.get("updatedAt") or issue["updated_at"],
        "comments": 0, "labels": issue["labels"], "assignees": issue["assignees"],
        "events": [], "page": 1, "hasNext": False,
    }))


def search(page, url):
    title = "Clarify Python documentation examples"
    timestamp = "2026-01-01T00:00:00Z"
    issue = {
        "repo": "demo/guide", "number": 37, "title": title, "body": "Review examples.",
        "url": "https://github.com/demo/guide/issues/37", "labels": ["documentation"],
        "language": "Python", "updatedAt": timestamp, "comments": 0, "assignees": [],
        "discussion": None, "prs": None, "pending": True,
    }
    queries = []

    def results(route):
        query = parse_qs(urlsplit(route.request.url).query)["q"][0]
        queries.append(query)
        route.fulfill(json={"query": query, "issues": [issue], "scannedAt": timestamp,
                            "total": 1, "incomplete": False})

    mock_public_info(page, url, issue["repo"], {**issue, "assignees": ["alice"]})
    page.route("**/api/search?*", results)
    page.goto(url + "/?demo=1")
    aside = panel(page)
    ask(aside, "帮我搜索 Python 文档 Issue")
    expect(aside).to_contain_text(title)
    assert len(queries) == 1 and "python" in queries[0].lower()
    aside.get_by_role("button", name="查看全部结果").click()
    expect(page.locator("main .issue")).to_contain_text(title)
    expect(page.locator(".work-check")).to_contain_text("待核实")
    expect(page.locator(".repo-preview")).to_contain_text("MIT")
    # Changes from GitHub between search and selection must reach both surfaces.
    verified = {**issue, "prCheck": {"timeline": "complete", "open": "complete"}, "pending": False, "assignees": ["alice"], "prs": [], "discussion": []}
    page.route("**/api/evidence?*", lambda route: route.fulfill(json=verified))
    page.get_by_role("button", name="核实并进入工作区").click()
    expect(page.locator(".evidence")).to_contain_text("@alice")
    expect(page.locator(".thread-header")).to_contain_text("@test-author")
    expect(page.locator(".repo-full").get_by_role("link", name="README")).to_have_attribute(
        "href", "https://github.com/demo/guide#readme")
    aside = panel(page)
    ask(aside, "起草英文留言")
    expect(aside.locator(".pi-preview")).to_contain_text("duplicating work")
    aside.get_by_role("button", name="保存到草稿箱").click()
    expect(page.locator(".draft-tools")).to_contain_text("已存入草稿箱")
    ask(aside, "起草英文留言")
    expect(aside.locator(".pi-preview")).to_be_visible()
    page.get_by_role("button", name="编辑", exact=True).click()
    page.get_by_label("编辑英文草稿").fill("New manual draft")
    expect(aside).to_contain_text("工作区内容已更新")
    expect(aside.locator(".pi-apply")).to_have_count(0)
    expect(page.get_by_label("编辑英文草稿")).to_have_value("New manual draft")


def check_duplicates(page, url):
    """Drive the real search & evidence APIs offline. No matching timeline event exists."""
    from unittest.mock import patch

    from server import GitHub
    from test_pr_evidence import META, REPO, issue, pull

    pulls = []

    def respond(path):
        if path.startswith("/search/issues?"):
            return {"items": [issue()], "incomplete_results": False, "total_count": 1}, False
        if path == f"/repos/{REPO}":
            return META, False
        if path == f"/repos/{REPO}/issues/3":
            return issue(), False
        if path.startswith(f"/repos/{REPO}/pulls?"):
            return pulls, False
        if path.startswith(f"/repos/{REPO}/issues/3/timeline?"):
            return [{"event": "labeled"}], False
        raise AssertionError(path)

    mock_public_info(page, url, REPO, issue())
    with patch.object(GitHub, "get", side_effect=respond):
        for endpoint in ("search", "evidence"):
            page.route(url + f"/api/{endpoint}?*", lambda route: route.continue_())
        page.goto(url + "/?demo=1")
        page.get_by_role("button", name="GitHub 搜索", exact=True).click()
        page.get_by_label("关键词或 GitHub 搜索语法").fill("repo:" + REPO)
        page.get_by_role("button", name="搜索 Issue", exact=True).click()
        page.get_by_role("button", name="核实并进入工作区").click()
        page.locator(".evidence").get_by_role("button", name="负责人和关联 PR").click()
        details = page.locator(".read-source")
        expect(details).to_contain_text("暂未发现直接引用")
        page.get_by_role("checkbox", name="我已核对 负责人和关联 PR").check()

        pulls.extend([pull(13, "", "Document a reproducible --fail-on-change example"), pull()])
        page.get_by_role("button", name="刷新证据").click()
        expect(details).to_contain_text("Closes #3")
        expect(details).to_contain_text("仅标题相似")
        expect(details.get_by_role("link", name="#10")).to_have_attribute("href", pull()["html_url"])
        expect(details.get_by_role("link", name="#13")).to_be_visible()
        expect(page.locator(".progress")).to_contain_text("0 / 3")
        expect(page.locator(".draft-body")).to_contain_text("duplicating work")
        aside = panel(page)
        ask(aside, "检查已有工作")
        answer = aside.locator(".pi-answer").last
        expect(answer).to_contain_text("已有相关工作")
        expect(answer).to_contain_text("#10")
        expect(answer).to_contain_text("仅标题相似，待核实 · #13")


if __name__ == "__main__":
    if not (DIST / "index.html").is_file():
        raise SystemExit("Run npm run build first.")
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, sync_playwright() as pw:
        Thread(target=server.serve_forever, daemon=True).start()
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        url = f"http://127.0.0.1:{server.server_port}"
        blocked = []

        def offline(route):
            target = route.request.url
            if target.startswith(url + "/") and (
                not target.startswith(url + "/api/") or target in (url + "/api/lab", url + "/api/session")
            ):
                route.continue_()
            elif target == url + "/api/assistant":
                route.fulfill(json={"model": "Offline model"})
            elif target == url + "/api/agent":
                from offline_agent import respond
                respond(route)
            elif target.startswith(url + "/api/contributing?"):
                repo = parse_qs(urlsplit(target).query)["repo"][0]
                route.fulfill(json={"repo": repo, "ref": "a" * 40, "status": "missing", "files": []})
            else:
                blocked.append(target)
                route.abort()

        try:
            for scenario in (planned_repair, demo, api_models, search, check_duplicates):
                page = browser.new_page(viewport={"width": 1440, "height": 900})
                page.set_default_timeout(8000)
                page.context.route("**/*", offline)
                scenario(page, url)
                page.close()
                assert not blocked, f"Unexpected requests: {blocked}"
                print(f"Pi {scenario.__name__} passed")
        finally:
            browser.close()
            server.shutdown()
