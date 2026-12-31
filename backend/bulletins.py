"""Fixed public RSS subscriptions with per-source caches and original links."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from html import unescape
from http.client import HTTPException
import json
import logging
from pathlib import Path
import re
import threading
import time
from urllib.parse import urlsplit
from urllib.request import Request, build_opener
from xml.etree import ElementTree

from server import NoRedirect, ScanError

SOURCES = {
    "open": (
        ("开源中国", "https://www.oschina.net/news/rss"),
        ("GitHub", "https://blog.github.com/changelog/feed/"),
    ),
    "ai": (
        ("量子位", "https://www.qbitai.com/feed"),
        ("OpenAI", "https://openai.com/news/rss.xml"),
        ("Hugging Face", "https://huggingface.co/blog/feed.xml"),
    ),
}
TTL = 900
WEEK = 7 * 24 * 3600
MAX_BYTES = 3 * 1024 * 1024


def _recent(rows, now):
    """Keep the rolling window even on a cache hit or a prolonged outage."""
    for row in rows:
        try:
            date = datetime.fromisoformat(row["published"])
            if date.tzinfo is not None and 0 <= now - date.timestamp() < WEEK:
                yield {**row, "published": date.astimezone(timezone.utc).isoformat()}
        except (KeyError, TypeError, ValueError, OverflowError, OSError):
            continue


def _fetch(name, url):
    request = Request(url, headers={"User-Agent": "ContribLens/0.5 RSS reader", "Accept": "application/rss+xml, application/xml"})
    with build_opener(NoRedirect()).open(request, timeout=10) as response:
        raw = response.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES or b"<!DOCTYPE" in raw.upper() or b"<!ENTITY" in raw.upper():
        raise ValueError("Invalid feed")
    root = ElementTree.fromstring(raw)
    items = []
    for node in root.findall("./channel/item")[:500]:
        try:
            title = " ".join(unescape(node.findtext("title", "")).split())
            link = node.findtext("link", "").strip()
            target = urlsplit(link)
            date = parsedate_to_datetime(node.findtext("pubDate", ""))
            if (not title or len(link) > 4096 or date.tzinfo is None or date.timestamp() > time.time() + 300
                    or target.scheme != "https" or target.netloc != urlsplit(url).netloc
                    or re.search(r"[\s\\]", link)):
                continue
            items.append(dict(title=title[:240], url=link, source=name,
                              published=date.astimezone(timezone.utc).isoformat()))
        except (TypeError, ValueError, OverflowError):
            continue
    if not items:
        raise ValueError("Empty feed")
    return {"items": items, "at": time.time()}


class Bulletins:
    def __init__(self, directory: Path | None):
        self.directory = directory
        self.locks = {topic: threading.Lock() for topic in SOURCES}
        self.cache = {}
        self.retry = {}

    def _source(self, name, url):
        host = urlsplit(url).hostname
        path = self.directory / f"feed-{host}.json" if self.directory else None
        if path and url not in self.cache:
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(data.get("at"), (int, float)) and isinstance(data.get("items"), list) and all(
                    row["source"] == name and row["url"].startswith(f"https://{host}/")
                    and isinstance(row["title"], str) and isinstance(row["published"], str)
                    for row in data["items"]
                ):
                    self.cache[url] = data
            except (OSError, ValueError, TypeError, AttributeError, KeyError):
                pass
        previous = self.cache.get(url)
        if previous and 0 <= time.time() - previous["at"] < TTL:
            return previous, False
        if time.monotonic() < self.retry.get(url, 0):
            return previous, True
        try:
            data = _fetch(name, url)
        except (OSError, ValueError, HTTPException, ElementTree.ParseError, LookupError):
            self.retry[url] = time.monotonic() + 60
            return previous, True
        # Short RSS feeds can drop stories before their seventh day. Keep still
        # relevant entries from the previous fetch, preferring corrected titles.
        merged = {item["url"]: item for item in _recent(previous["items"], data["at"])} if previous else {}
        merged.update((item["url"], item) for item in _recent(data["items"], data["at"]))
        data["items"] = sorted(merged.values(), key=lambda item: item["published"], reverse=True)[:500]
        self.cache[url] = data
        if path:
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(".tmp")
                tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
                tmp.replace(path)
            except OSError:
                logging.warning("News cache unavailable for %s", host)
        return data, False

    def read(self, topic):
        if topic not in SOURCES:
            raise ScanError(400, "未知的资讯栏目。")
        with self.locks[topic], ThreadPoolExecutor(max_workers=3) as pool:
            futures = [(name, pool.submit(self._source, name, url)) for name, url in SOURCES[topic]]
            rows, sources = {}, []
            for name, job in futures:
                data, stale = job.result()
                sources.append({"name": name, "state": ("cached" if data else "offline") if stale else "ok",
                                "checked": data["at"] if data else None})
                if data:
                    rows.update((row["url"], row) for row in data["items"])
            items = sorted(_recent(rows.values(), time.time()), key=lambda r: r["published"], reverse=True)
            return {"items": items, "sources": sources}
