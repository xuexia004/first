"""Exercise the publicly distributable HTML. No API server, local models or GitHub required."""
import sys
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
import desktop
import agent_desktop
import notes_desktop


def button(page, label):
    return page.get_by_role('button', name=label, exact=True)


def run(browser, url, screenshots=None):
    requests, errors = [], []

    def record(request):
        target = urlsplit(request.url)
        # Edge opens its own downloads panel when the demo exports a patch.
        # Its internal resources are outside the page and make no network call.
        if target.scheme == 'edge' and target.netloc in {'downloads-hub', 'resources', 'fileicon'}:
            return
        if target[:3] != urlsplit(url)[:3]:
            requests.append(request.url)

    def fresh(width=1440, height=960):
        ctx = browser.new_context(viewport={'width': width, 'height': height}, reduced_motion='reduce')
        ctx.set_default_timeout(6000)
        ctx.on("request", record)
        ctx.on('page', lambda p: p.on('pageerror', lambda e: errors.append(str(e))))
        return ctx

    def shot(page, name):
        if screenshots:
            page.screenshot(path=screenshots / (name + '.png'), full_page=True)

    ctx = fresh()
    page = ctx.new_page()
    page.goto(url)
    expect(page.locator('.tabs b')).to_have_text(['40', '2', '12'])
    expect(button(page, 'GitHub 搜索')).to_have_count(0)
    shot(page, 'discover')
    desktop.exercise_contribution(page)
    print('Manual #218 · evidence, original failure, patch, checks, review, simulated merge, export, reset passed')
    ctx.close()
    for width in (1024, 1280, 1366, 1440):
        ctx = fresh(width, 800)
        page = ctx.new_page()
        page.goto(url)
        aside = agent_desktop.panel(page)
        page.evaluate('document.fonts.ready')
        action = button(page, '进入贡献工作区')
        action.scroll_into_view_if_needed()
        assert action.evaluate('''b => {
            const r=b.getBoundingClientRect()
            return b.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2))
        }'''), width
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), width
        shot(page, 'assistant-' + str(width))
        action.click()
        expect(page.locator('.backbar')).to_contain_text('#218')
        ctx.close()
    print('Pi sidebar + main action accessible at 1024, 1280, 1366, 1440')
    ctx = fresh(1280, 800)
    page = ctx.new_page()
    page.goto(url)
    page.locator('.tabs .active').click()
    aside = agent_desktop.panel(page)
    button(aside, '推荐当前列表前 3 条').click()
    expect(aside.locator('.pi-answer').last).to_contain_text('没有可推荐')
    expect(aside.locator('.pi-issue')).to_have_count(0)
    button(page, '演示指南').click()
    button(page, '体验 #218').click()
    button(aside, '演练修复与验证').click()
    expect(aside).to_contain_text('DemoClient(timeout=60)')
    expect(page.locator('.flow-footer')).to_contain_text('0 / 4')
    button(aside, '采纳补丁并查看验证').click()
    expect(page.locator('.flow-footer')).to_contain_text('3 / 4')
    shot(page, 'pi-patch')
    page.locator('.flow button').first.click()
    for index in range(3):
        step = page.locator('.disclosure').nth(index)
        if step.get_attribute('aria-expanded') != 'true':
            step.click()
        page.locator('main').get_by_role('checkbox').check()
    page.locator('.flow button').last.click()
    page.get_by_role('checkbox', name='我已审阅改动、验证结果和 PR 内容').check()
    button(page, '模拟提交 PR').click()
    page.get_by_label('模拟 PR 状态').select_option('merged')
    expect(page.locator('.pr-status')).to_have_text('模拟 · 已合并')
    shot(page, 'pi-merged')
    button(page, '贡献记录').click()
    button(page, '继续').click()
    expect(page.locator('.pr-status')).to_have_text('模拟 · 已合并')
    print('Pi category filtering, guided tour, assisted patch, manual verification, approval, simulated merge and resume passed')
    ctx.close()
    ctx = fresh()
    notes_desktop.exercise(ctx, url)
    print('Tabs and conflict recovery passed')
    ctx.close()
    assert not requests, requests
    assert not errors, errors
    print('Zero API/third-party requests and zero uncaught browser errors')


if __name__ == '__main__':
    with sync_playwright() as playwright:
        b = playwright.chromium.launch(executable_path=sys.argv[1])
        try:
            run(b, sys.argv[2], Path(sys.argv[3]) if len(sys.argv) > 3 else None)
        finally:
            b.close()
