"""Rank public GitHub activity from the ClickHouse Playground's github_events mirror."""

import json
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from http.client import HTTPException
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, build_opener

from server import NoRedirect, ScanError, valid_repo

_WINDOWS = {"1": 24, "7": 7, "30": 30}
_METRICS = {
    "issues": ("IssuesEvent", "opened", "number"),
    "stars": ("WatchEvent", "started", "id"),
}
_FRESH = 15 * 60
_STALE = 6 * 3600
_RETRY = 60
_LIMIT = 128 * 1024
_UNAVAILABLE = "暂时无法读取公开事件榜单，请稍后重试。"


def _query(days, metric):
    # Only these six statements can be executed. No search text, repository
    # names, user identifiers or tokens are sent to the public data source.
    event, action, key = _METRICS[metric]
    bins = _WINDOWS[days]
    # Align every repo to the same exclusive cutoff: the beginning of the
    # mirror's most recent minute. file_time prunes old on-disk data blocks.
    # The mirror may contain the same event from multiple ingest sources.
    # Deduplicate within each repository, including in the per-period chart.
    # LIMIT BY retains both the overall top 30 and the >= 5 accounts top 30.
    return f"""
        WITH toStartOfMinute((
            SELECT max(created_at) FROM github_events
            WHERE event_type = '{event}' AND file_time >= now() - INTERVAL 1 DAY
              AND created_at <= now()
        )) AS cutoff, cutoff - INTERVAL {int(days)} DAY AS start_t
        SELECT repo, n, actors, toUnixTimestamp(cutoff) AS until_ts,
               arrayMap(p -> arrayCount(x -> x.2 = p, unique_events), range({bins})) AS bins
        FROM (
            SELECT repo, n, actors,
                   arrayFilter((x, k) -> k = 1, records, arrayEnumerateUniq(records.1)) AS unique_events
            FROM (
                SELECT argMax(repo_name, created_at) AS repo,
                       uniqExact({key}) AS n, uniqExactIf(actor_id, actor_id > 0) AS actors,
                       groupArray(({key}, toUInt8(intDiv(dateDiff('second', start_t, created_at),
                                                         {3600 if days == '1' else 86400})))) AS records
                FROM github_events
                WHERE event_type = '{event}' AND action = '{action}' AND {key} > 0
                  AND file_time >= toStartOfHour(start_t)
                  AND created_at >= start_t AND created_at < cutoff
                GROUP BY lower(repo_name)
                ORDER BY n DESC, repo LIMIT 30 BY actors >= 5
            )
        )
        ORDER BY n DESC, repo LIMIT 60 FORMAT JSON
    """


def _integer(value):
    # The JSON format may quote UInt64 columns depending on server settings.
    if isinstance(value, str) and value.isascii() and value.isdecimal() and len(value) < 16:
        value = int(value)
    if type(value) is not int or not 0 <= value < 2 ** 53:
        raise ValueError
    return value


def _parse(raw, days, metric):
    data = json.loads(raw)
    rows = data["data"]
    if (not isinstance(rows, list) or not 0 < len(rows) <= 60
            or _integer(data["rows"]) != len(rows) or "exception" in data):
        raise ValueError
    cutoff = _integer(rows[0]["until_ts"])
    end = datetime.fromtimestamp(cutoff, timezone.utc)
    now = datetime.now(timezone.utc)
    if not now - timedelta(days=1) <= end <= now + timedelta(minutes=5):
        raise ValueError
    items = []
    names = set()
    for row in rows:
        repo = row["repo"]
        count, actors = _integer(row["n"]), _integer(row["actors"])
        values = row["bins"]
        if (not valid_repo(repo) or repo.lower() in names or _integer(row["until_ts"]) != cutoff
                or not count or actors > count or not isinstance(values, list) or len(values) != _WINDOWS[days]):
            raise ValueError
        bins = [_integer(v) for v in values]
        if sum(bins) != count:
            raise ValueError
        names.add(repo.lower())
        items.append({"repo": repo, "url": "https://github.com/" + repo, "count": count,
                      "actors": actors, "bins": bins})
    items.sort(key=lambda item: (-item["count"], item["repo"]))
    # The frontend can switch between both rankings without another request.
    # Drop lower-ranked single-author results that cannot enter either list.
    items = items[:30] + [item for item in items[30:] if item["actors"] >= 5]
    return {
        "days": int(days), "metric": metric, "items": items,
        "startAt": (end - timedelta(days=int(days))).isoformat(), "endAt": end.isoformat(),
        "fetchedAt": now.isoformat(), "stale": False,
    }


def _load(days, metric):
    params = urlencode({"user": "play", "query": " ".join(_query(days, metric).split())})
    request = Request("https://play.clickhouse.com/?" + params,
                      headers={"Accept": "application/json", "User-Agent": "ContribLens"})
    try:
        with build_opener(NoRedirect()).open(request, timeout=16) as response:
            raw = response.read(_LIMIT + 1)
        if len(raw) > _LIMIT:
            raise ValueError
        return _parse(raw, days, metric)
    except HTTPError as exc:
        exc.close()
        if exc.code == 429:
            raise ScanError(429, "趋势数据源暂时限流，请稍后重试。") from exc
        raise ScanError(502, _UNAVAILABLE) from exc
    except TimeoutError as exc:
        raise ScanError(504, "读取趋势数据超时，请稍后重试。") from exc
    except (URLError, HTTPException, OSError, KeyError, TypeError, OverflowError, ValueError, RecursionError) as exc:
        raise ScanError(502, _UNAVAILABLE) from exc


@dataclass
class _Snapshot:
    data: dict | None = None
    loaded: float = 0
    retry: float = 0
    error: tuple[int, str] | None = None


# Six bounded cache entries. A miss refreshes once per process per key, even
# when multiple users open the same tab together. Throttle failed requests too.
_LOCKS = {(d, m): threading.Lock() for d in _WINDOWS for m in _METRICS}
_CACHE = {}


def trends(days="7", metric="issues"):
    if not isinstance(days, str) or days not in _WINDOWS or not isinstance(metric, str) or metric not in _METRICS:
        raise ScanError(400, "请选择近 1、7 或 30 天及新建 Issue 或新增 Star。")
    key = days, metric
    with _LOCKS[key]:
        entry = _CACHE.setdefault(key, _Snapshot())
        now = time.monotonic()
        if entry.data and now - entry.loaded < _FRESH:
            return entry.data
        if entry.error is None or now >= entry.retry:
            try:
                entry.data = _load(days, metric)
                entry.loaded = time.monotonic()
                entry.error = None
                return entry.data
            except ScanError as exc:
                entry.error = exc.status, str(exc)
                entry.retry = time.monotonic() + _RETRY
        if entry.data and time.monotonic() - entry.loaded <= _STALE:
            return {**entry.data, "stale": True}
        raise ScanError(*entry.error)
