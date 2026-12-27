"""Touch regression test. Build first, then python -B tests/mobile.py /usr/bin/chromium [dist] [screenshots]."""
from http.server import ThreadingHTTPServer
from pathlib import Path
import sys
from threading import Thread

from playwright.sync_api import expect, sync_playwright

from feed_desktop import Offline, ORIGIN

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server


def exercise(page, url, shots):
    page.set_default_timeout(12000)
    page.goto(url + '/?demo=1')
    expect(page.locator('.entry')).to_have_count(8)
    page.evaluate('document.fonts.ready')

    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def fits(label, sizes=(320, 390, 768, 860, 1009)):
        for width in sizes:
            page.set_viewport_size({'width': width, 'height': 844 if width < 700 else 960})
            if label == 'discover':
                expect(page.locator('.detail')).to_have_count(int(width >= 860))
            problems = page.evaluate("""() => {
              const problems = []
              const [brand, space] = ['.brand','.personal-nav'].map(s =>
                document.querySelector(s)?.getBoundingClientRect())
              if (brand && space && space.top > brand.bottom) problems.push('header wrapping')
              for (const el of document.querySelectorAll(
                'html,body,.navbar,.toolbar,.tools,.list-card,.detail,.stage-panel,.pr-layout,.pi-shell,' +
                'dialog[open],.space-side,.space-panel,.pi-controls,.story-side,.story-summary,.thread-source,.task-row')) {
                if (el.clientWidth && el.scrollWidth > el.clientWidth + 1) {
                  problems.push([el.className || el.tagName, el.scrollWidth, el.clientWidth])
                }
              }
              return problems
            }""")
            if shots and (problems or width in (320, 390, 768)):
                page.screenshot(path=shots / f"{label}-{width}.png", animations="disabled")
            assert not problems, (label, width, problems)
        page.set_viewport_size({'width': 390, 'height': 844})
        print('PASS', label)

    fits('discover', (320, 356, 390, 411, 561, 701, 768, 860, 1009))
    for label, name in [('search', 'GitHub 搜索'), ('scan', '扫描仓库'), ('filter', '筛选')]:
        button(name).tap()
        expect(page.locator('dialog[open]:not(.pi-shell)')).to_be_visible()
        fits(label)
        button('关闭').tap()
    button('个人空间').tap()
    fits('profile')
    button('推荐偏好').tap()
    fits('preferences')
    button('账户与同步').tap()
    fits('account')
    button('返回').tap()
    button('Pi Agent 助手').tap()
    expect(page.locator('dialog.pi-shell[open] .pi-head')).to_be_visible()
    fits('assistant', (320, 390, 768, 1009))
    button('关闭助手').tap()
    page.locator('.issue').nth(1).tap()
    expect(page.locator('.entry.selected + .detail h2')).to_contain_text('structured tool output')
    page.locator('.issue').nth(1).tap()
    expect(page.locator('.detail')).to_have_count(0)
    page.locator('.issue').first.tap()
    expect(page.locator('.entry.selected + .detail h2')).to_contain_text('timeout defaults')
    fits('details', (320, 390, 768, 859))
    button('进入贡献工作区').tap()
    expect(page.locator('.story-summary')).to_be_visible()
    fits('workspace')
    button('进行中').tap()
    fits('progress')
    button('继续').tap()
    for n in range(3):
        trigger = page.locator('.disclosure').nth(n)
        if trigger.get_attribute('aria-expanded') != 'true':
            trigger.tap()
        page.locator('.evidence .check').tap()
    expect(page.locator('.progress')).to_contain_text('3 / 3')
    step = page.locator('.flow button')
    step.nth(1).tap()
    button('载入演示文件').tap()
    expect(page.locator('.source-lines')).to_contain_text('DemoClient')
    fits('investigation')
    step.nth(2).tap()
    button('运行原文检查').tap()
    expect(page.locator('.log.before')).to_be_visible()
    button('采用示例修改').tap()
    button('生成补丁并检查').tap()
    expect(page.locator('.diff')).to_contain_text('DemoClient(timeout=60)')
    fits('changes')
    step.nth(3).tap()
    expect(page.locator('.result')).to_contain_text('已通过')
    fits('checks')
    step.nth(4).tap()
    fits('pr')
    approval = page.get_by_role('checkbox', name='我已审阅改动、验证结果和 PR 内容')
    approval.check()
    button('模拟提交 PR').tap()
    expect(page.locator('.pr-status')).to_contain_text('待评审')
    fits('tracking')
    button('贡献记录').tap()
    fits('records')

    # Use the same offline GitHub fixtures as the desktop discovery test.
    feed = Offline(server.DIST)
    page.route(ORIGIN + '/**', feed)
    page.goto(ORIGIN)
    expect(page.locator('.feed-tabs b')).to_have_text(['32', '24', '8'])
    button('换一批').tap()
    assert not any(path == '/api/repository' for path, _ in feed.calls)
    fits('feed', (320, 390, 561, 701, 768, 859))
    page.locator('.issue').first.tap()
    expect(page.locator('.repo-metrics')).to_contain_text('1,024')
    fits('repository', (320, 390, 768, 859))
    button('核实并进入工作区').tap()
    expect(page.locator('#thread ol > li')).to_have_count(3)
    button('展开完整原文').tap()
    expect(page.locator('#original pre code')).to_contain_text('retry(request)')
    fits('thread')
    button('进行中').tap()
    feed.closed = True
    button('追踪最新状态').tap()
    expect(page.locator('.task-row')).to_contain_text('已关闭')
    fits('follow')
    assert not feed.unexpected, feed.unexpected


if __name__ == '__main__':
    if len(sys.argv) > 2:
        server.DIST = Path(sys.argv[2]).resolve()
    output = Path(sys.argv[3]) if len(sys.argv) > 3 else None
    if output:
        output.mkdir(parents=True, exist_ok=True)
    with ThreadingHTTPServer(('127.0.0.1', 0), server.Handler) as host, sync_playwright() as pw:
        Thread(target=host.serve_forever, daemon=True).start()
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        origin = f'http://127.0.0.1:{host.server_port}'
        errors = []

        def offline(route):
            target = route.request.url
            if not target.startswith(origin + '/') or (
                target.startswith(origin + '/api/') and target.split('/api/')[1] not in ('session', 'lab', 'assistant')
            ):
                errors.append(target)
                return route.abort()
            route.continue_()

        try:
            page = browser.new_page(viewport={'width': 390, 'height': 844}, has_touch=True,
                                    is_mobile=True, device_scale_factor=1, reduced_motion='reduce')
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.route('**/*', offline)
            exercise(page, origin, output)
            assert not errors, errors
        finally:
            browser.close()
            host.shutdown()
