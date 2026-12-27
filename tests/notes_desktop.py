"""Offline Chromium regression for local drafts shared by two tabs."""

import json
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright


def button(page, name):
    return page.get_by_role("button", name=name, exact=True)


def edit(page, number, *, resume=False):
    page.get_by_label("搜索 Issue", exact=True).fill(f"#{number}")
    button(page, "继续处理 · 核对与沟通" if resume else "进入贡献工作区").click()
    button(page, "编辑").click()
    return page.get_by_label("编辑英文草稿")


def exercise(ctx, url):
    # Both tabs are opened before either has made any edits.
    a, b = ctx.new_page(), ctx.new_page()
    a.goto(url)
    b.goto(url)
    edit(a, 218).fill("A's draft for #218")
    button(a, "完成").click()
    edit(b, 164).fill("B's draft for #164")
    button(b, "完成").click()
    a.reload()
    b.reload()
    expect(a.locator(".draft-body")).to_have_text("A's draft for #218")
    expect(b.locator(".draft-body")).to_have_text("B's draft for #164")
    button(b, "贡献记录").click()
    expect(b.locator(".record")).to_have_count(2)

    # Open both editors before changing either one. Never replace the textarea
    # contents during typing, even if the other tab has a newer draft.
    b.goto(url)
    field_b = edit(b, 218, resume=True)
    button(a, "编辑").click()
    field_a = a.get_by_label("编辑英文草稿")
    field_a.fill("Newer A")
    expect(b.locator(".note-stale")).to_be_visible()
    expect(field_b).to_have_value("A's draft for #218")
    field_b.fill("Competing B")
    dialog = b.get_by_role("dialog")
    expect(dialog).to_contain_text("Competing B")
    expect(dialog).to_contain_text("Newer A")
    with b.expect_download() as download:
        button(b, "备份两个版本").click()
    backup = json.loads(download.value.path().read_text(encoding="utf-8"))
    assert backup["local"]["draft"] == "Competing B"
    assert backup["remote"]["draft"] == "Newer A"

    # A new edit since opening the dialog invalidates the overwrite choice.
    field_a.fill("A updated again")
    button(b, "保留本页版本").click()
    expect(dialog).to_contain_text("A updated again")
    button(b, "保留本页版本").click()
    expect(dialog).to_have_count(0)
    expect(a.locator(".note-stale")).to_be_visible()
    button(a, "载入最新版本").click()
    expect(field_a).to_have_value("Competing B")
    field_b.fill("Latest B")
    expect(a.locator(".note-stale")).to_be_visible()
    field_a.fill("Discard this edit")
    button(a, "使用另一标签页版本").click()
    expect(field_a).to_have_value("Latest B")
    a.reload()
    expect(a.locator(".draft-body")).to_have_text("Latest B")

    # Queue both writers on the very same version to force true contention.
    button(a, "编辑").click()
    for round_number in range(5):
        a.evaluate("""() => new Promise(acquired => {
            navigator.locks.request("contriblens:notes", () =>
               new Promise(resolve => { window.finish = resolve; acquired() }))
        })""")
        for count, field in enumerate((field_a, field_b), 1):
            field.fill(f"Queued A {round_number}" if count == 1 else f"Queued B {round_number}")
            a.evaluate("""async count => {
              const start = Date.now()
              while ((await navigator.locks.query()).pending
                    .filter(lock => lock.name === 'contriblens:notes').length !== count) {
                if (Date.now() - start > 3000) throw Error('Missing queued writer')
                await new Promise(resolve => setTimeout(resolve, 20))
              }
            }""", count)
        a.evaluate("window.finish()")
        expect(dialog).to_contain_text(f"Queued A {round_number}")
        expect(dialog).to_contain_text(f"Queued B {round_number}")
        button(b, "使用另一标签页版本").click()
        expect(field_b).to_have_value(f"Queued A {round_number}")


if __name__ == "__main__":
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parents[1] / "dist"
    handler = partial(SimpleHTTPRequestHandler, directory=str(dist))
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server, sync_playwright() as pw:
        Thread(target=server.serve_forever, daemon=True).start()
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        try:
            url = f"http://127.0.0.1:{server.server_port}"
            context = browser.new_context(viewport={"width": 1280, "height": 800})
            context.set_default_timeout(6000)
            context.route("**/*", lambda r: r.continue_() if r.request.url.startswith(url + "/") else r.abort())
            exercise(context, url + "/?demo=1")
            print("Cross-tab drafts passed")
        finally:
            browser.close()
            server.shutdown()
