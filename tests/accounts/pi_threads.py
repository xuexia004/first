"""Two independent Edge profiles, real SQLite sync, isolated model and Issue fixtures."""
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from journey import account, button, open_issue, pi, start, stored
from privacy_journey import sharing
from profile_tabs import running


def exercise(browser, url, output):
    user = {"username": "PiThreads", "password": "isolated-test-only"}
    calls, pending = [], []

    def answer(route):
        messages = route.request.post_data_json["messages"]
        question = messages[-1]["content"]
        calls.append(messages)
        if question == "first delayed question":
            pending.append(route)
        else:
            route.fulfill(json={"tool": "", "text": "answer " + question})

    def profile(action):
        p = browser.new_page(viewport={"width": 1440, "height": 900})
        p.set_default_timeout(10000)
        response = p.context.request.post(url + "/api/auth/local/" + action, headers={"Origin": url}, data=user)
        assert response.ok, response.status
        p.route("**/api/assistant", lambda route: route.fulfill(json={"model": "offline"}))
        p.route("**/api/agent", answer)
        start(p, url)
        expect(account(p)).to_contain_text("已同步")
        open_issue(p, 218)
        return p

    def ask(panel, question):
        field = panel.get_by_label("向 Pi 提问")
        field.fill(question)
        field.press("Enter")
        expect(panel.locator(".pi-answer").last).to_have_text("answer " + question)

    first = profile("register")
    headers = {"X-CSRF-Token": first.context.request.get(url + "/api/session").json()["csrf"]}
    chat = pi(first)
    ask(chat, "device only")
    button(chat, "关闭助手").click()
    sharing(first, True)
    chat = pi(first)
    expect(chat.locator(".pi-answer")).to_have_count(0)
    button(chat, "历史会话").click()
    chat.locator(".pi-thread").filter(has_text="device only").click()
    expect(chat.locator(".pi-local-turn")).to_contain_text("answer device only")
    first.keyboard.press("Escape")
    expect(chat).to_be_visible()
    ask(chat, "initial thread")
    field = chat.get_by_label("向 Pi 提问")
    with first.expect_request("**/api/agent"):
        field.fill("first delayed question")
        field.press("Enter")
    field.fill("draft one")
    button(chat, "新会话").click()
    expect(field).to_have_value("")
    expect(chat.locator(".pi-answer")).to_have_count(0)
    ask(chat, "independent thread")
    assert "initial thread" not in str(calls[-1]) and "device only" not in str(calls[-1])
    field.fill("draft two")
    pending.pop().fulfill(json={"tool": "", "text": "late response"})
    expect(chat.locator(".pi-links i")).to_have_count(0)
    expect(chat.locator(".pi-answer")).to_have_text("answer independent thread")
    button(chat, "历史会话").click()
    expect(chat.locator(".pi-thread")).to_have_count(3)
    if output:
        first.screenshot(path=output / "thread-switch.png")
    chat.get_by_label("搜索历史消息").fill("late response")
    chat.locator(".pi-thread").click()
    expect(field).to_have_value("draft one")
    expect(chat.locator(".pi-answer").last).to_have_text("late response")
    for n in range(3, 13):
        ask(chat, "round " + str(n))
    expect(chat.locator(".pi-turn")).to_have_count(12)
    cloud = stored(first, url, headers, wait_for="round 12")
    rows = [r for r in cloud if r["kind"] == "conversation"]
    assert len(rows) == 3 and "device only" not in str(rows)
    assert sorted(len(r["value"]["turns"]) for r in rows) == [1, 2, 10]
    first.reload()
    chat = pi(first)
    expect(chat.locator(".pi-turn")).to_have_count(12)
    button(chat, "历史会话").click()
    chat.locator(".pi-thread").filter(has_text="independent thread").click()
    expect(field).to_have_value("draft two")
    expect(chat.locator(".pi-turn")).to_have_count(1)

    other = profile("login")
    sharing(other, True)
    remote = pi(other)
    button(remote, "历史会话").click()
    expect(remote.locator(".pi-thread")).to_have_count(2)
    remote.get_by_label("搜索历史消息").fill("round 5")
    remote.locator(".pi-thread").click()
    expect(remote.locator(".pi-turn")).to_have_count(12)
    expect(remote.locator(".pi-user").nth(4)).to_be_in_viewport()
    expect(remote.get_by_label("向 Pi 提问")).to_have_value("")
    button(remote, "清空当前对话").click()
    expect(remote.locator(".pi-turn")).to_have_count(0)
    button(remote, "历史会话").click()
    remote.locator(".pi-thread").filter(has_text="independent thread").click()
    expect(remote.locator(".pi-answer")).to_have_text("answer independent thread")
    expect(account(other)).to_contain_text("已同步")
    remaining = [r for r in stored(first, url, headers) if r["kind"] == "conversation"]
    assert len(remaining) == 1 and "independent thread" in str(remaining)
    print("PASS local-only archive, late reply, draft isolation, 12 rounds, two devices, search and scoped clear")


if __name__ == "__main__":
    with running() as base, sync_playwright() as pw:
        edge = pw.chromium.launch(executable_path=sys.argv[1])
        try:
            exercise(edge, base, Path(sys.argv[2]) if len(sys.argv) > 2 else None)
        finally:
            edge.close()
