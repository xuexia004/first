"""Offline browser checks for native customizable selects and the listbox fallback."""

from http.server import ThreadingHTTPServer
from pathlib import Path
import sys
from threading import Thread

from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server import DIST, Handler


def exercise(page, url, force_fallback):
    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def picker(name):
        return page.get_by_role("combobox", name=name, exact=True)

    page.set_default_timeout(5000)
    if force_fallback:
        page.add_init_script("""
            const supports = CSS.supports.bind(CSS)
            CSS.supports = (...args) => args[0] !== 'appearance: base-select' && supports(...args)
        """)
    page.route("**/api/**", lambda route: route.fulfill(status=503, json={"error": "Offline"}))
    page.route("**/api/session", lambda route: route.fulfill(json={"configured": False, "user": None}))
    page.route("**/api/assistant", lambda route: route.fulfill(json={"model": "Offline test model"}))
    page.goto(url + "/?demo=1")

    sort = picker("排序")
    listbox = sort.evaluate("node => node.tagName === 'BUTTON'")
    if force_fallback:
        assert listbox
    sort.click()
    page.keyboard.press("ArrowDown")
    page.keyboard.press("Enter")
    expect(sort.locator("..").locator(".picker-value")).to_have_text("最近更新")
    picker("选择仓库").click()
    if listbox:
        panel = page.get_by_role("listbox")
        expect(panel).to_be_in_viewport(ratio=1)
        expect(panel).to_have_css("border-radius", "13px")
    else:
        expect(page.locator("select:open")).to_be_visible()
    page.keyboard.press("Escape")

    button("筛选").click()
    picker("Issue 标签").click()
    page.keyboard.press("Escape")
    expect(page.get_by_role("dialog")).to_be_visible()
    button("关闭").click()

    button("GitHub 搜索").click()
    picker("项目语言").click()
    page.keyboard.press("End")
    page.keyboard.press("Enter")
    expect(page.locator(".query-preview")).to_contain_text("language:Elixir")
    picker("项目语言").click()
    page.keyboard.type("rust")
    page.keyboard.press("Enter")
    picker("贡献方向").click()
    if listbox:
        page.get_by_role("option", name="文档 · documentation").click()
    else:
        page.keyboard.press("ArrowDown")
        page.keyboard.press("Enter")
    expect(page.locator(".query-preview")).to_contain_text("language:Rust label:documentation")
    button("关闭").click()

    button("Pi Agent 助手").click()
    picker("助手模式").click()
    if listbox:
        expect(page.get_by_role("listbox")).to_be_in_viewport(ratio=1)
    page.keyboard.press("Escape")
    expect(page.locator(".pi-shell")).to_be_visible()


if __name__ == "__main__":
    if not (DIST / "index.html").is_file():
        raise SystemExit("Run npm run build first.")
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, sync_playwright() as pw:
        Thread(target=server.serve_forever, daemon=True).start()
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        try:
            for fallback in (False, True):
                page = browser.new_page(viewport={"width": 1280, "height": 800}, reduced_motion="reduce")
                exercise(page, f"http://127.0.0.1:{server.server_port}/", fallback)
                page.close()
            print("Desktop menu checks passed")
        finally:
            browser.close()
            server.shutdown()
