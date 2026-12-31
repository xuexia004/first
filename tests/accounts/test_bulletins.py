"""A short or stale RSS feed must still respect the rolling seven-day window."""
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from backend.bulletins import Bulletins, TTL, WEEK, _fetch


NOW = 1800000000


def story(name, url, age, key):
    return {"source": name, "title": key, "url": url + key,
            "published": datetime.fromtimestamp(NOW - age, timezone.utc).isoformat()}


class NewsWindow(unittest.TestCase):
    def test_boundary_even_on_cache_hit_and_outage(self):
        def source(name, url):
            return {"at": NOW, "items": [
                story(name, url, WEEK - 10, "soon"), story(name, url, WEEK, "expired"),
                story(name, url, -1, "future"), story(name, url, 30, "recent"),
                dict(story(name, url, 5, "broken"), published="bad"),
            ]}
        with TemporaryDirectory() as folder, patch("backend.bulletins.time.time", return_value=NOW) as now:
            directory = Path(folder)
            with patch("backend.bulletins._fetch", side_effect=source):
                self.assertEqual([x["title"] for x in Bulletins(directory).read("open")["items"]],
                                 ["recent", "recent", "soon", "soon"])
            cache = Bulletins(directory)
            with patch("backend.bulletins._fetch", side_effect=TimeoutError()) as fetch:
                now.return_value += 10
                self.assertEqual([r["title"] for r in cache.read("open")["items"]], ["recent", "recent"])
                fetch.assert_not_called()
                now.return_value += WEEK
                stale = cache.read("open")
                self.assertFalse(stale["items"])
                self.assertTrue(all(s["state"] == "cached" for s in stale["sources"]))

    def test_shorter_feed_keeps_recent_items_and_corrects_repeated_urls(self):
        cache = Bulletins(None)
        with patch("backend.bulletins.time.time", return_value=NOW) as now, patch("backend.bulletins._fetch") as fetch:
            fetch.side_effect = lambda n, u: {"at": NOW, "items": [story(n, u, 300, "A"), story(n, u, 50, "B")]}
            cache.read("ai")
            now.return_value += TTL + 1
            fetch.side_effect = lambda n, u: {"at": now.return_value, "items": [dict(story(n, u, 50, "B"), title="C")]}
            rows = cache.read("ai")["items"]
            self.assertEqual([r["title"] for r in rows], ["C"] * 3 + ["A"] * 3)

    def test_more_than_twelve_stories_per_source(self):
        items = [f"<item><title>{i}</title><link>https://example.org/{i}</link>"
                 "<pubDate>Tue, 01 Jan 2019 09:00:00 GMT</pubDate></item>" for i in range(35)]
        with patch("backend.bulletins.build_opener") as opener:
            response = opener.return_value.open.return_value.__enter__.return_value
            response.read.return_value = ("<rss><channel>" + "".join(items) + "</channel></rss>").encode()
            self.assertEqual(len(_fetch("test", "https://example.org/rss")["items"]), 35)
