"""Public HTML and metadata, plus optional owner-only aggregate report."""
from html import escape
import logging
import os
import sqlite3

from fastapi import HTTPException, Request
from fastapi.responses import HTMLResponse, PlainTextResponse, RedirectResponse, Response
from starlette.concurrency import run_in_threadpool

import server
from .analytics import Counts, LABELS, PAGES as EVENTS
from .pages import PAGES, Site


def report_page(stats):
    data = stats.report()
    headers = ''.join(f'<th scope="col">{label}</th>' for label in LABELS.values())
    rows = ''.join('<tr><th scope="row">' + escape(day) + '</th>' + ''.join(f'<td>{n}</td>' for n in numbers) +
                   '</tr>' for day, numbers in data)
    if not rows:
        rows = f'<tr><td colspan="{len(LABELS)+1}">暂无数据</td></tr>'
    return f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="robots" content="noindex,nofollow"><title>访问统计 · ContribLens</title>
    <link rel="icon" href="/lens.svg"><link rel="stylesheet" href="/pages.css"></head>
    <body><header><a class="brand" href="/"><img alt="" width="34" height="34" src="/lens.svg">ContribLens</a>
    <a href="/">返回首页</a></header><main><article>
    <div class="intro"><span>最近 30 天 · UTC</span><h1>访问统计</h1></div>
    <div class="copy"><p>按成功请求计数，含刷新、自动加载与测试流量。同一人可产生多次请求。</p>
    <div class="metrics" tabindex="0" role="region" aria-label="每日请求数">
    <table><thead><tr><th scope="col">日期</th>{headers}</tr></thead><tbody>{rows}</tbody></table></div>
    <p class="note">仅保留日期、功能和次数。无用户标识，无第三方跟踪。</p></div></article></main>
    <footer><a href="/privacy.html">隐私政策</a><a href="/terms.html">条款与条件</a></footer></body></html>"""


def install_site(app):
    site = Site()

    @app.api_route("/sitemap.xml", methods=["GET", "HEAD"])
    def sitemap():
        return Response(site.sitemap(), media_type="application/xml")

    @app.api_route("/robots.txt", methods=["GET", "HEAD"])
    def robots():
        return PlainTextResponse(site.robots())

    @app.api_route("/favicon.ico", methods=["GET", "HEAD"])
    def icon():
        return RedirectResponse("/lens.svg", status_code=308)

    @app.api_route("/terms", methods=["GET", "HEAD"])
    @app.api_route("/privacy", methods=["GET", "HEAD"])
    def alias(request: Request):
        return RedirectResponse(request.scope["path"] + ".html", status_code=308)

    def page(request: Request):
        url = request.scope["path"]
        path = "/" if url == "/index.html" else url
        try:
            html = (server.DIST / PAGES[path]).read_text(encoding="utf-8")
        except FileNotFoundError:
            raise HTTPException(404) from None
        query = bool(request.scope["query_string"]) or url == "/index.html"
        headers = {} if site.indexable and not query else {"X-Robots-Tag": "noindex, nofollow"}
        return HTMLResponse(site.page(html, path, query), headers=headers)

    for path in (*PAGES, "/index.html"):
        app.add_api_route(path, page, methods=["GET", "HEAD"], include_in_schema=False)

    path = os.getenv("CONTRIBLENS_ANALYTICS_DB")
    if not path:
        return
    try:
        counts = Counts(path)
    except sqlite3.Error:
        logging.getLogger(__name__).warning("Could not open site metrics database")
        return

    @app.middleware("http")
    async def totals(request, call_next):
        response = await call_next(request)
        event = EVENTS.get(request.scope["path"])
        if request.method == "GET" and response.status_code == 200 and event:
            await run_in_threadpool(counts.increment, event)
        return response

    # The public deployment never mounts this route. A personal instance requires
    # the same upstream owner-only access gate as GitHub App registration.
    if (os.getenv("GITHUB_APP_SETUP_DIR") and os.getenv("CONTRIBLENS_HTTPS_EDGE") == "1"
            and os.getenv("CONTRIBLENS_OWNER_REPORT") == "1"):
        @app.get("/_reports/usage")
        def report():
            return HTMLResponse(report_page(counts), headers={"Cache-Control": "no-store",
                                                              "X-Robots-Tag": "noindex, nofollow"})
