"""Run after npm run build. Isolated desktop sessions, no model or GitHub traffic."""
import json
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from feed_desktop import Offline, ORIGIN

SDK = 'modelcontextprotocol/python-sdk'


def exercise(page, dist, output=None):
    fixture = Offline(dist)
    calls, pending = [], []

    def model(route):
        data = route.request.post_data_json
        calls.append(data)
        if data['messages'][-1]['content'] == 'slow-A':
            pending.append(route)
        else:
            number = json.loads(data['context'])['issue']['number']
            route.fulfill(json={'tool': '', 'text': f'answer to {number}'})

    def button(text):
        return aside.get_by_role('button', name=text, exact=True)

    def switch(number):
        button('切换到' + SDK + '#' + str(number)).click()
        expect(aside.locator('.pi-context')).to_contain_text(f'#{number}')
        expect(page.locator('.backbar')).to_contain_text(f'#{number}')

    def ask(text):
        field.fill(text)
        field.press('Enter')

    page.set_default_timeout(10000)
    page.context.route('**/*', fixture)
    page.route('**/api/assistant', lambda route: route.fulfill(json={'model': 'offline'}))
    page.route('**/api/agent', model)
    page.goto(ORIGIN + '/?demo=1')
    # Simulate a pre-upgrade overview with a conversation outside the filtered list.
    page.evaluate("""old => localStorage.setItem('contriblens:v1:pi:overview', JSON.stringify(old))""",
                  [{'q': 'legacy', 'answer': 'old reply', 'trace': [], 'mode': 'API · offline',
                    'context': 'demo:' + SDK + '#164'}])
    page.get_by_label('搜索 Issue', exact=True).fill('#218')
    page.get_by_role('button', name='进入贡献工作区', exact=True).click()
    toggle = page.get_by_role('button', name='Pi Agent 助手', exact=True)
    toggle.click()
    aside = page.locator('aside[aria-label="Pi 助手"]')
    field = aside.get_by_label('向 Pi 提问', exact=True)
    expect(aside.get_by_label('助手模式')).to_have_value('model')
    expect(aside.locator('.pi-answer')).to_have_count(0)
    button('编辑此 Issue 记忆').click()
    memory = aside.locator('.pi-memory textarea')
    memory.fill('session-A-memory')
    button('保存记忆').click()
    ask('private note')
    expect(aside.locator('.pi-answer')).to_have_text('answer to 218')
    assert 'session-A-memory' not in str(calls[-1])
    button('编辑此 Issue 记忆').click()
    expect(memory).to_have_value('session-A-memory')
    aside.get_by_role('checkbox', name='此 Issue 提问时附给').check()
    button('保存记忆').click()
    with page.expect_request('**/api/agent'):
        ask('slow-A')
    expect(button('停止')).to_be_visible()
    assert json.loads(calls[-1]['context'])['issueMemory'] == 'session-A-memory'
    field.fill('draft-A')
    button('关联其他 Issue').click()
    aside.get_by_label('搜索会话').fill('#184')
    aside.locator('.pi-select').filter(has_text='#184').click()
    expect(page.locator('.backbar')).to_contain_text('#184')
    expect(field).to_have_value('')
    expect(button('停止')).to_have_count(0)
    ask('separate-B')
    expect(aside.locator('.pi-answer')).to_have_text('answer to 184')
    assert 'slow-A' not in str(calls[-1]) and 'session-A-memory' not in str(calls[-1])
    assert 'private note' not in str(calls[-1])
    pending[0].fulfill(json={'tool': '', 'text': 'delayed reply to A'})
    expect(aside.locator('.pi-links i')).to_have_count(0)
    expect(aside.locator('.pi-answer')).to_have_text('answer to 184')
    field.fill('draft-B')
    switch(218)
    expect(field).to_have_value('draft-A')
    expect(aside.locator('.pi-answer')).to_have_text(['answer to 218', 'delayed reply to A'])
    if output:
        page.screenshot(path=output / 'pi-current.png', animations='disabled')
    button('管理 Issue 会话').click()
    if output:
        page.screenshot(path=output / 'pi-sidebar.png', animations='disabled')
    button('隐藏' + SDK + '#184').click()
    button('已隐藏').click()
    button('恢复' + SDK + '#184').click()
    page.keyboard.press('Escape')
    expect(aside).to_be_visible()
    switch(184)
    expect(field).to_have_value('draft-B')
    button('清空当前对话').click()
    expect(aside.locator('.pi-answer')).to_have_count(0)
    switch(164)
    expect(aside.locator('.pi-answer')).to_have_text('old reply')
    page.reload()
    toggle.click()
    switch(218)
    expect(field).to_have_value('draft-A')
    expect(aside.locator('.pi-answer').last).to_have_text('delayed reply to A')
    button('编辑此 Issue 记忆').click()
    expect(memory).to_have_value('session-A-memory')
    page.keyboard.press('Escape')
    page.route('**/api/evidence?*', lambda route: route.fulfill(status=503, json={'error': 'offline'}))
    button('关联其他 Issue').click()
    aside.get_by_label('搜索会话').fill('https://github.com/example/unknown/issues/42')
    aside.locator('.pi-select').filter(has_text='example/unknown#42').click()
    expect(aside.locator('.pi-status')).to_contain_text('暂时无法核实')
    expect(field).to_have_count(0)
    expect(aside.locator('.pi-answer')).to_have_count(0)
    button('返回').click()
    expect(field).to_have_value('draft-A')
    assert page.evaluate('document.body.scrollWidth <= innerWidth')
    assert not fixture.unexpected, fixture.unexpected
    print('PASS concurrent chats, drafts, memory consent, legacy recovery, archive, clear and reload')


if __name__ == '__main__':
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parents[1] / 'dist'
    output = Path(sys.argv[3]) if len(sys.argv) > 3 else None
    if output:
        output.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else '/usr/bin/chromium')
        try:
            exercise(browser.new_page(viewport={'width': 1440, 'height': 900}, reduced_motion='reduce'), dist, output)
        finally:
            browser.close()
