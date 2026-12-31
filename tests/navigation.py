"""Offline route regression. Usage: python -B tests/navigation.py [chromium_path] [dist_path]."""
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from feed_desktop import Offline, ORIGIN, ISSUES, UPDATED


class Fixture(Offline):
    signed_in = False

    def api(self, path, params):
        if path == '/api/assistant':
            return {'model': 'Offline'}
        if path == '/api/search':
            issue = next(i for i in ISSUES if params['q'] == 'repo:' + i['repo'])
            return {'query': params['q'], 'issues': [issue], 'incomplete': False, 'total': 1, 'scannedAt': UPDATED}
        if self.signed_in:
            if path == '/api/session':
                return {'configured': True, 'user': {'id': '72', 'login': 'fixture'}, 'csrf': 'fixture'}
            if path == '/api/sync':
                return {'records': [{'kind': 'note', 'key': 'fixture/project-1#1', 'version': 1,
                                     'value': {'issue': ISSUES[0], 'work': {'step': 0, 'via': 'feed'}}}]}
        return super().api(path, params)


def exercise(page, fixture):
    def click(name):
        page.get_by_role('button', name=name, exact=True).click()

    titles = page.locator('.issue .row-body b')
    detail = page.locator('.detail h2')
    review = page.locator('.review h1')
    page.goto(ORIGIN)
    expect(titles).to_have_count(8)
    page.get_by_label('排序', exact=True).select_option('rank')
    click('下一页')
    page.locator('.issue').nth(1).click()
    order = titles.all_text_contents()
    expect(detail).to_have_text(order[1])
    page.locator('.entry.selected .save').click()
    expect(page.locator('.entry.selected .save')).to_have_attribute('aria-pressed', 'true')
    expect(titles).to_have_text(order)
    expect(detail).to_have_text(order[1])
    click('Pi Agent 助手')
    expect(page.locator('.pi-context')).to_contain_text('#10')
    click('关闭助手')
    page.reload()
    expect(detail).to_have_text(order[1])
    expect(titles).to_have_text(order)

    page.locator('.feed-tabs button').last.click()
    page.locator('.issue').nth(2).click()
    filtered = titles.all_text_contents()
    page.locator('.wide').click()
    expect(review).to_have_text(filtered[2])
    page.reload()
    expect(review).to_have_text(filtered[2])
    click('返回列表')
    expect(page.locator('.feed-tabs [aria-pressed="true"]')).to_contain_text('欢迎协助')
    expect(titles).to_have_text(filtered)
    expect(detail).to_have_text(filtered[2])

    def search(n):
        click('GitHub 搜索')
        click('重置')
        page.locator('#github-query').fill(f'repo:fixture/project-{n}')
        click('搜索 Issue')
        expect(titles).to_have_text([f'Trace sample {n}'])

    # Two searches share a URL. Back and Forward must recover the correct result set.
    search(1)
    search(2)
    # Repeated reloads exercise the first paint before a Forward navigation.
    for _ in range(3):
        page.go_back()
        expect(titles).to_have_text(['Trace sample 1'])
        expect(page.locator('.query-edit')).to_have_text('repo:fixture/project-1')
        page.reload()
        expect(titles).to_have_text(['Trace sample 1'])
        page.go_forward()
        expect(titles).to_have_text(['Trace sample 2'])
    assert 'Truncated search result' not in page.evaluate('JSON.stringify(history.state)')
    page.locator('.issue').first.click()
    click('核实并进入工作区')
    expect(review).to_have_text('Trace sample 2')
    click('返回列表')
    expect(page.locator('.tabs [aria-pressed="true"]')).to_contain_text('已有相关工作')
    expect(detail).to_have_text('Trace sample 2')

    page.goto(ORIGIN + '/?demo=1')
    expect(titles.first).to_have_text('Document client timeout defaults')
    click('返回推荐')
    expect(page.locator('.feed-tabs')).to_be_visible()
    assert 'demo=' not in page.url
    page.go_back()
    expect(titles.first).to_have_text('Document client timeout defaults')
    page.locator('.issue').first.click()
    page.locator('.wide').click()
    expect(review).to_have_text('Document client timeout defaults')
    click('返回列表')
    page.locator('.issue').nth(1).click()
    page.locator('.wide').click()
    expect(review).to_have_text('Add examples for structured tool output')
    page.locator('.task-switch button[data-tip]:not([aria-current])').first.click()
    expect(review).to_have_text('Document client timeout defaults')

    # User input must survive Back without leaking into another task.
    click('Pi Agent 助手')
    message = page.locator('.pi-shell textarea')
    message.fill('Unsent text for #218')
    page.go_back()
    expect(page.locator('.pi-shell')).to_have_count(0)
    expect(review).to_have_text('Add examples for structured tool output')
    click('Pi Agent 助手')
    expect(message).to_have_value('')
    click('关闭助手')
    page.go_forward()
    expect(review).to_have_text('Document client timeout defaults')
    click('Pi Agent 助手')
    expect(message).to_have_value('Unsent text for #218')
    click('关闭助手')
    click('返回列表')
    expect(detail).to_have_text('Add examples for structured tool output')

    for name in ['进行中', '我的收藏', '草稿箱', '贡献记录']:
        click(name)
        page.reload()
        expect(page.locator('nav [aria-current]')).to_have_attribute('aria-label', name)
    page.go_back()
    expect(page.locator('nav [aria-current]')).to_have_attribute('aria-label', '草稿箱')

    # Unknown tasks have a safe fallback. A fresh device should enter automatically after sync.
    page.goto(ORIGIN + '/?demo=1#review/fixture%2Fproject-1%231')
    expect(page.locator('.empty a')).to_have_attribute('href', ISSUES[0]['url'])
    fixture.signed_in = True
    page.reload()
    expect(review).to_have_text(ISSUES[0]['title'])
    expect(page.locator('.note-stale')).to_have_count(0)


if __name__ == '__main__':
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parents[1] / 'dist'
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        try:
            for width in (390, 1280):
                fixture = Fixture(dist)
                page = browser.new_page(viewport={'width': width, 'height': 844}, reduced_motion='reduce',
                                        is_mobile=width < 800, has_touch=width < 800)
                errors = []
                page.on('pageerror', lambda e: errors.append(str(e)))
                page.route('**/*', fixture)
                try:
                    exercise(page, fixture)
                    assert not errors, errors
                    assert not fixture.unexpected, fixture.unexpected
                    print('PASS', width, 'bookmark, navigation, Pi, refresh and task links')
                finally:
                    page.close()
        finally:
            browser.close()
