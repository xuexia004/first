"""Two-tab Pi regressions on a disposable local account. Pass a Chromium executable."""
import sys

from playwright.sync_api import expect, sync_playwright

from journey import account, button, open_issue, pi, space, start, stored
from privacy_journey import sharing
from profile_tabs import running


ISSUE = "demo:modelcontextprotocol/python-sdk#218"


def sign_in(context, url, username, action="register"):
    user = {"username": username, "password": "isolated-test-only"}
    result = context.request.post(url + "/api/auth/local/" + action, headers={"Origin": url}, data=user)
    assert result.ok, result.status
    session = context.request.get(url + "/api/session").json()
    return {"X-CSRF-Token": session["csrf"]}, "contriblens:pending:" + session["user"]["id"]


def tab(context, url, *, enable=False, guest=False, calls=None):
    page = context.new_page()
    page.set_default_timeout(10000)
    page.route("**/api/assistant", lambda r: r.fulfill(json={"model": "offline"} if calls is not None else {}))

    def answer(route):
        messages = route.request.post_data_json["messages"]
        calls.append([item["content"] for item in messages])
        route.fulfill(json={"tool": "", "text": "Reply to " + messages[-1]["content"]})

    page.route("**/api/agent", answer if calls is not None else lambda route: route.abort())
    start(page, url)
    if not guest:
        expect(account(page)).to_contain_text("已同步")
    if enable:
        sharing(page, True)
    open_issue(page, 218)
    panel = pi(page)
    if not guest:
        expect(panel).to_contain_text("已开启同步")
    return page, panel


def send(panel, text):
    field = panel.get_by_label("向 Pi 提问", exact=True)
    field.fill(text)
    field.press("Enter")
    expect(panel.locator(".pi-turn .pi-user").last).to_have_text(text)


def failed_put(page):
    return page.expect_event("requestfailed", predicate=lambda r: r.method == "PUT" and r.url.endswith("/api/sync"))


def questions(records):
    pages = sorted((r for r in records if r["kind"] == "conversation" and r["value"]), key=lambda r: r["key"])
    return [[t["q"] for t in row["value"]["turns"]] for row in pages]


def offline(browser, url, username, *, reverse=False, count=0, separate=False, clear=False):
    context = browser.new_context(viewport={"width": 1440, "height": 980})
    headers, key = sign_in(context, url, username)
    history = ["shared " + str(n) for n in range(count)]
    for offset in range(0, count, 10):
        page_id = ISSUE + (f":p{offset // 10}" if offset else "")
        turns = [{"q": q, "answer": "answer", "mode": "快捷任务", "context": ISSUE} for q in history[offset:offset + 10]]
        response = context.request.put(url + "/api/sync", headers={**headers, "Origin": url},
                                       data={"kind": "conversation", "key": page_id, "version": 0, "value": {"turns": turns}})
        assert response.ok, response.text()
    a, first = tab(context, url, enable=True)
    b, second = tab(context, url)
    for panel in (first, second):
        expect(panel.locator(".pi-turn")).to_have_count(count)
    if separate:
        button(second, "新会话").click()
    context.set_offline(True)
    left, right = ["A 下一步做什么", "A 接下来怎么做"], ["B 下一步做什么"]
    if clear:
        with failed_put(a):
            button(first, "清空当前对话").click()
        left, history = [], []
    edits = [(a, first, left), (b, second, right)]
    expected = history.copy()
    for page, panel, items in reversed(edits) if reverse else edits:
        for text in items:
            with failed_put(page):
                send(panel, text)
            expected.append(text)
    pending = b.evaluate("key => Object.values(JSON.parse(localStorage.getItem(key) || '{}'))", key)
    a.close()
    b.close()
    context.set_offline(False)
    reopened, chat = tab(context, url)
    rows = questions(stored(reopened, url, headers))
    wanted = [left, right] if separate else [expected[n:n + 10] for n in range(0, len(expected), 10)]
    assert questions(pending) == wanted and rows == wanted, (questions(pending), rows, wanted)
    if not separate:
        expect(chat.locator(".pi-turn .pi-user")).to_have_text(expected)
    assert not reopened.evaluate("key => localStorage.getItem(key)", key)
    context.close()
    print("PASS", username, "offline and restored page sizes", [len(page) for page in rows])


def delayed_put(browser, url, *, success):
    context = browser.new_context(viewport={"width": 1440, "height": 980})
    headers, key = sign_in(context, url, "PiLate" + str(success))
    a, first = tab(context, url, enable=True)
    b, second = tab(context, url)
    held = []

    def hold(route):
        if route.request.method == "PUT" and not held:
            held.append(route)
        else:
            route.continue_()

    a.route("**/api/sync", hold)
    b.route("**/api/sync", lambda r: r.abort() if r.request.method == "PUT" else r.continue_())
    left, right = "A 下一步做什么", "B 接下来怎么做"
    with a.expect_request(lambda r: r.method == "PUT" and r.url.endswith("/api/sync")):
        send(first, left)
    with failed_put(b):
        send(second, right)
    if success:
        held[0].continue_()
        expect(account(a)).to_contain_text("已同步")
    else:
        with failed_put(a):
            held[0].abort()
        expect(account(a)).to_contain_text("同步异常")
        pending = a.evaluate("key => Object.values(JSON.parse(localStorage.getItem(key)))", key)
        assert questions(pending) == [[left, right]]
    a.close()
    b.close()
    page, chat = tab(context, url)
    expect(chat.locator(".pi-turn .pi-user")).to_have_text([left, right])
    assert questions(stored(page, url, headers)) == [[left, right]]
    context.close()
    print("PASS delayed PUT", "ack" if success else "failure")


def revoke(browser, url):
    context = browser.new_context(viewport={"width": 1440, "height": 980})
    headers, _ = sign_in(context, url, "PiOptOut")
    a, first = tab(context, url, enable=True)
    b, _ = tab(context, url)
    send(first, "shared 下一步做什么")
    expect(account(a)).to_contain_text("已同步")
    sharing(b, False)
    expect(first.locator(".pi-shared")).to_have_count(0)
    puts = []
    context.on("request", lambda r: puts.append(r.post_data_json) if r.method == "PUT" and r.url.endswith("/api/sync") else None)
    send(first, "device only 下一步做什么")
    first.get_by_label("向 Pi 提问").fill("private draft")
    sharing(b, True)
    expect(first.locator(".pi-turn .pi-user")).to_have_text(["shared 下一步做什么"])
    assert "device only" not in str(puts) and questions(stored(a, url, headers)) == [["shared 下一步做什么"]]
    button(space(b, "账户与同步"), "退出登录").click()
    for page in (a, b):
        expect(account(page)).to_contain_text("登录 / 注册")
    assert context.request.get(url + "/api/sync", headers=headers).status == 401
    sign_in(context, url, "PiAnother")
    start(a, url)
    expect(account(a)).to_contain_text("已同步")
    open_issue(a, 218)
    chat = pi(a)
    expect(chat.locator(".pi-turn, .pi-shared")).to_have_count(0)
    expect(chat.get_by_label("向 Pi 提问")).to_have_value("")
    context.close()
    print("PASS cross-tab revocation, local-only message, sign-out and account isolation")


def selection(browser, url, *, explicit=False, shared=False):
    context = browser.new_context(viewport={"width": 1440, "height": 980})
    if shared:
        sign_in(context, url, "PiSelected")
    calls = []
    a, first = tab(context, url, guest=not shared, enable=shared, calls=calls)
    original, draft, separate, follow = "A primary thread", "A unfinished draft", "B separate thread", "A follow up"
    send(first, original)
    if explicit:
        button(first, "历史会话").click()
        first.locator(".pi-thread").filter(has_text=original).click()
    field = first.get_by_label("向 Pi 提问", exact=True)
    field.fill(draft)
    other = context
    if shared:
        expect(account(a)).to_contain_text("已同步")
        other = browser.new_context(viewport={"width": 1440, "height": 980})
        sign_in(other, url, "PiSelected", "login")
    b, second = tab(other, url, guest=not shared, enable=shared, calls=calls)
    expect(second.locator(".pi-current")).to_have_text(original)
    button(second, "新会话").click()
    send(second, separate)
    if shared:
        expect(account(b)).to_contain_text("已同步")
    a.bring_to_front()
    expect(first.locator(".pi-history-toggle small")).to_have_text("2", timeout=15000)
    selected, text = first.locator(".pi-current").inner_text(), field.input_value()
    send(first, follow)
    assert (selected, text, calls[-1]) == (original, draft, [original, "Reply to " + original, follow]), (
        selected, text, calls[-1])
    button(first, "历史会话").click()
    first.locator(".pi-thread").filter(has_text=separate).click()
    expect(first.locator(".pi-answer")).to_have_text("Reply to " + separate)
    context.close()
    if shared:
        other.close()
    print("PASS selection, draft, request history and manual switch", explicit, shared)


def draft_only(browser, url):
    context = browser.new_context(viewport={"width": 1440, "height": 980})
    calls = []
    a, first = tab(context, url, guest=True, calls=calls)
    field = first.get_by_label("向 Pi 提问")
    field.fill("no reply yet")
    _, second = tab(context, url, guest=True, calls=calls)
    button(second, "新会话").click()
    send(second, "other tab")
    expect(first.locator(".pi-history-toggle small")).to_have_text("2")
    expect(field).to_have_value("no reply yet")
    a.reload()
    first = pi(a)
    expect(field).to_have_value("no reply yet")
    send(first, "first send")
    assert calls[-1] == ["first send"], calls
    context.close()
    print("PASS an unsent first draft stays on the original thread through reload")


if __name__ == "__main__":
    with running() as url, sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=sys.argv[1])
        try:
            offline(browser, url, "PiOffline")
            offline(browser, url, "PiReverse", reverse=True)
            offline(browser, url, "PiPaged", count=9)
            offline(browser, url, "PiOther", separate=True)
            offline(browser, url, "PiClear", count=12, clear=True)
            delayed_put(browser, url, success=False)
            delayed_put(browser, url, success=True)
            revoke(browser, url)
            selection(browser, url)
            selection(browser, url, explicit=True)
            selection(browser, url, shared=True)
            draft_only(browser, url)
        finally:
            browser.close()
