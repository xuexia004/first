"""Run the FastAPI development API privately on an ephemeral port alongside Vite."""
import os
import socket
import subprocess
import sys
import time
from threading import Thread

import uvicorn

from backend.app import create_app


def main():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        api = uvicorn.Server(uvicorn.Config(create_app(), access_log=False, proxy_headers=False))
        thread = Thread(target=api.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        while not api.started:
            if not thread.is_alive():
                return 1
            time.sleep(0.02)
        env = {**os.environ, "CONTRIBLENS_API": f"http://127.0.0.1:{sock.getsockname()[1]}"}
        try:
            return subprocess.call(
                ["node", "node_modules/vite/bin/vite.js", "--strictPort", *sys.argv[1:]], env=env
            )
        finally:
            api.should_exit = True
            thread.join(timeout=5)


if __name__ == "__main__":
    sys.exit(main())
