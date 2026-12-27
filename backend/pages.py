"""Trusted canonical URLs shared by the production and standard-library servers."""
from html import escape
import os
import re
from urllib.parse import urlsplit

PAGES = {"/": "index.html", "/privacy.html": "privacy.html", "/terms.html": "terms.html"}
ORIGIN = re.compile(r"https?://(?:[a-zA-Z0-9.-]+|\[::1\])(?::[0-9]+)?")
EMAIL = re.compile(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,63}")


class Site:
    def __init__(self, default="http://127.0.0.1:3000"):
        origin = os.getenv("APP_ORIGIN", "").strip() or default
        if not ORIGIN.fullmatch(origin) or not urlsplit(origin).hostname:
            raise ValueError("APP_ORIGIN must be a site origin without path or trailing slash")
        self.origin = origin
        self.operator = os.getenv("SITE_OPERATOR", "").strip()
        self.email = os.getenv("SITE_CONTACT_EMAIL", "").strip()
        if self.email and not EMAIL.fullmatch(self.email):
            raise ValueError("Invalid SITE_CONTACT_EMAIL")
        self.indexable = (os.getenv("SITE_INDEXABLE") == "1" and origin.startswith("https://")
                          and not os.getenv("GITHUB_APP_SETUP_DIR") and not urlsplit(origin).hostname.rstrip(".").endswith(".preview.chatgpt.site"))

    def robots(self):
        rules = "Allow: /\nDisallow: /api/\nDisallow: /_reports/\nDisallow: /*?" if self.indexable else "Disallow: /"
        return f"User-agent: *\n{rules}\nSitemap: {self.origin}/sitemap.xml\n"

    def sitemap(self):
        urls = "".join(f"<url><loc>{escape(self.origin + path)}</loc></url>\n" for path in PAGES)
        return ('<?xml version="1.0" encoding="UTF-8"?>\n'
                '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + urls + '</urlset>\n')

    def page(self, html, path, query=False):
        # Never copy the incoming Host, query or user content into metadata.
        head, end, body = html.partition("</head>")
        if not end:
            return html
        head = head.replace('rel="canonical" href="' + path + '"', f'rel="canonical" href="{self.origin}{path}"')
        head = head.replace('property="og:url" content="/"', f'property="og:url" content="{self.origin}/"')
        head = head.replace('content="/share.jpg"', f'content="{self.origin}/share.jpg"')
        if self.indexable and not query:
            head = head.replace('content="noindex,nofollow"', 'content="index,follow"')
        if path != "/":
            if self.operator:
                body = body.replace('<span data-operator>当前实例的部署者</span>', escape(self.operator))
            if self.email:
                body = re.sub(r"<span data-contact>[^<]*</span>",
                              f'如需访问、更正或删除服务器记录，请联系 <a href="mailto:{self.email}">{self.email}</a>。',
                              body)
        return head + end + body
