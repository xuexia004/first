"""Run the development API privately on an ephemeral port alongside Vite."""

import os
import subprocess
import sys
from http.server import ThreadingHTTPServer
from threading import Thread

from server import Handler


def main():
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as api:
        Thread(target=api.serve_forever, daemon=True).start()
        env = {**os.environ, "CONTRIBLENS_API": f"http://127.0.0.1:{api.server_port}"}
        try:
            return subprocess.call(
                ["node", "node_modules/vite/bin/vite.js", *sys.argv[1:]], env=env
            )
        finally:
            api.shutdown()


if __name__ == "__main__":
    sys.exit(main())
