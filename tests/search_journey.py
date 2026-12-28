"""Regression for metadata, discovery source, session errors and Pi commit failures."""
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from feed_desktop import ISSUES, ORIGIN, UPDATED, Offline


class Search(Offline):
    def api(self, path, params):
        if path == '/api/assistant':
            return {'model': 'Offline model'}
        if path == '/api/search':
            # GitHub issue search omits the language. /repository returns it for this task.
            task = {**ISSUES[0], 'language': '', 'labels': []}
            return {'query': params['q'], 'issues': [task], 'incomplete': False, 'total': 1, 'scannedAt': UPDATED}
        return super().api(path, params)


def exercise(browser, dist):
    page = browser.new_page(viewport={'width': 1440, 'height': 900}, reduced_motion='reduce')
    page.set_default_timeout(15000)
    fixture = Search(dist)
    page.route('**/*', fixture)
    page.goto(ORIGIN)

    def click(name):
        page.get_by_role('button', name=name, exact=True).click()

    def search():
        click('GitHub 搜索')
        click('重置')
        page.locator('#github-query').fill('repo:fixture/project-1')
        click('搜索 Issue')

    page.locator('.entry').first.wait_for()
    search()
    expect(page.locator('h1')).to_have_text('GitHub 搜索结果')
    expect(page.locator('.repo-heading span')).to_have_text('Python')
    points = page.locator('.analysis li').first
    expect(points).to_contain_text('Python 匹配')
    expect(points).to_contain_text('+30')
    page.locator('.entry .save').first.click()
    click('返回推荐')
    click('我的收藏')
    page.reload()
    expect(page.locator('.entry .repo-name')).to_have_text('fixture/project-1')
    page.locator('.detail button.primary').click()
    expect(page.locator('.story-summary small')).to_contain_text('GitHub 搜索')
    click('进行中')
    page.reload()
    expect(page.locator('.task-row .task-info small')).to_have_text('GitHub 搜索')

    click('发现 Issue')
    page.route('**/api/search?*', lambda route: route.fulfill(status=401, content_type='text/html', body='Sign in'))
    search()
    expect(page.locator('#search-error')).to_contain_text('访问已过期')
    assert not fixture.unexpected, fixture.unexpected
    page.close()

    # A successful evidence API response alone does not guarantee local persistence.
    page = browser.new_page(viewport={'width': 1440, 'height': 900}, reduced_motion='reduce')
    page.route('**/*', fixture)
    page.goto(ORIGIN)
    page.locator('.entry').first.wait_for()
    page.evaluate("""() => {
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function(...args) {
        if (this.name === 'notes') throw new DOMException('fixture', 'QuotaExceededError')
        return put.apply(this, args)
      }
    }""")
    click('Pi Agent 助手')
    page.get_by_label('向 Pi 提问', exact=True).fill('准备 PR 草稿')
    page.get_by_label('向 Pi 提问', exact=True).press('Enter')
    click('查看 PR 草稿')
    expect(page.locator('.toast')).to_contain_text('本地写入未完成')
    expect(page.locator('.pi-shell')).not_to_contain_text('已应用到本地工作区')
    assert not fixture.unexpected, fixture.unexpected
    page.close()


if __name__ == '__main__':
    expect.set_options(timeout=15000)
    with sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else '/usr/bin/chromium')
        try:
            exercise(browser, Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parents[1] / 'dist')
            print('PASS metadata scoring, saved origin, 401 and failed Pi persistence')
        finally:
            browser.close()
