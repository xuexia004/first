"""First-party traffic counts. Store only a UTC day, a fixed event name and a total."""
from contextlib import closing
from datetime import datetime, timedelta, timezone
import logging
import os
import sqlite3
from threading import Lock

LABELS = {
    "home": "首页访问", "feed": "加载推荐", "search": "搜索 Issue", "scan": "扫描仓库",
    "evidence": "核实证据", "context": "源码调查", "pr": "查询 PR",
}
PAGES = {"/": "home", "/index.html": "home", "/api/discover": "feed",
         **{"/api/" + key: key for key in ("search", "scan", "evidence", "context", "pr")}}
RETENTION = 30
log = logging.getLogger(__name__)


def today():
    return datetime.now(timezone.utc).date()


class Counts:
    def __init__(self, path):
        self.path = path
        self.lock = Lock()
        self.swept = None
        with closing(self.connect()) as conn:
            conn.execute("CREATE TABLE IF NOT EXISTS counts (day TEXT, event TEXT, n INTEGER,"
                         " PRIMARY KEY(day,event)) WITHOUT ROWID")
            self.clean(conn, today())

    def connect(self):
        return sqlite3.connect(self.path, timeout=0.2, isolation_level=None)

    def clean(self, conn, day):
        if day != self.swept:
            conn.execute("DELETE FROM counts WHERE day < ?", ((day - timedelta(days=RETENTION - 1)).isoformat(),))
            self.swept = day

    def increment(self, event):
        if event not in LABELS:
            return
        try:
            with self.lock, closing(self.connect()) as conn:
                day = today()
                self.clean(conn, day)
                conn.execute("INSERT INTO counts VALUES(?,?,1) ON CONFLICT(day,event) DO UPDATE SET n=n+1",
                             (day.isoformat(), event))
        except sqlite3.Error:
            log.warning("Could not update aggregate counter")

    def report(self):
        with self.lock, closing(self.connect()) as conn:
            self.clean(conn, today())
            totals = {}
            for day, event, count in conn.execute("SELECT day,event,n FROM counts ORDER BY day DESC"):
                if event in LABELS:
                    totals.setdefault(day, {})[event] = int(count)
            return [(day, [values.get(event, 0) for event in LABELS]) for day, values in totals.items()]


if __name__ == "__main__":
    path = os.getenv("CONTRIBLENS_ANALYTICS_DB")
    if not path:
        raise SystemExit("未配置访问统计")
    print("UTC 日期", *LABELS.values(), sep="\t")
    for day, counts in Counts(path).report():
        print(day, *counts, sep="\t")
