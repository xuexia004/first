"""Headless acceptance runner. Requires built dist and a migrated, disposable PostgreSQL DB."""
import base64
import hashlib
import os
import secrets
import socket
import sys
import time
from contextlib import contextmanager
from html import escape
from pathlib import Path
from threading import Thread
from unittest.mock import patch
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
import uvicorn
from fastapi.responses import HTMLResponse
from playwright.sync_api import sync_playwright

import journey

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import assistant_local
from backend.app import create_app


def mock_provider(app, url):
    """Intercept only OAuth network boundaries. Never enable this in a deployed app."""
    ids = {name: secrets.randbits(51) + 1 for name in ("Alice", "Bob")}
    codes, tokens = {}, {}

    @app.middleware("http")
    async def provider(request, call_next):
        if request.url.path == "/fake/github":
            q = request.query_params
            assert q["redirect_uri"] == url + "/api/auth/github/callback"
            assert q["code_challenge_method"] == "S256" and not q.get("scope")
            forms = []
            for name in ids:
                code = secrets.token_urlsafe(24)
                codes[code] = name, q["code_challenge"]
                fields = urlencode({"state": q["state"], "code": code})
                forms.append(f'<a role="button" href="{escape(q["redirect_uri"] + "?" + fields)}">{name}</a>')
            return HTMLResponse("LOCAL TEST ONLY " + " ".join(forms))
        response = await call_next(request)
        location = urlsplit(response.headers.get("location", ""))
        if location.netloc:
            assert (location.scheme, location.netloc, location.path) == ("https", "github.com", "/login/oauth/authorize")
            response.headers["location"] = "/fake/github?" + location.query
        return response

    def exchange(request):
        if request.method == "POST":
            assert str(request.url) == "https://github.com/login/oauth/access_token"
            data = parse_qs(request.content.decode())
            name, challenge = codes.pop(data["code"][0])
            digest = hashlib.sha256(data["code_verifier"][0].encode()).digest()
            assert base64.urlsafe_b64encode(digest).decode().rstrip("=") == challenge
            assert data["redirect_uri"][0] == url + "/api/auth/github/callback"
            token = secrets.token_urlsafe(32)
            tokens[token] = name
            return httpx.Response(200, json={"access_token": token, "token_type": "bearer", "scope": ""})
        assert str(request.url) == "https://api.github.com/user"
        name = tokens.pop(request.headers["authorization"].removeprefix("Bearer "))
        return httpx.Response(200, json={"id": ids[name], "login": name.lower()})

    app.state.github_http = httpx.MockTransport(exchange)


@contextmanager
def running(standin=journey.completion):
    if not os.environ.get("DATABASE_URL"):
        raise RuntimeError("Set DATABASE_URL to a migrated test database")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        url = "http://127.0.0.1:" + str(sock.getsockname()[1])
        settings = dict(APP_ORIGIN=url, GITHUB_CLIENT_ID="local-test", GITHUB_CLIENT_SECRET="local-test",
                        OPENAI_MODEL="Pi-QA", OPENAI_API_KEY="test-only")
        with (patch.dict(os.environ, settings), patch.object(assistant_local, "_completion", standin),
              patch.object(assistant_local, "CONFIG_FILE") as config):
            config.read_text.return_value = ""
            app = create_app()
            mock_provider(app, url)
            server = uvicorn.Server(uvicorn.Config(app, access_log=False, log_level="warning"))
            thread = Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
            thread.start()
            try:
                while not server.started:
                    if not thread.is_alive():
                        raise RuntimeError("API failed to start")
                    time.sleep(0.02)
                yield url
            finally:
                server.should_exit = True
                thread.join(timeout=10)


if __name__ == "__main__":
    with running() as url, sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=sys.argv[1])
        try:
            journey.exercise(browser, url, Path(sys.argv[2]))
            print("PASS guest → Alice → Pi → demo PR → second device → Bob → guest")
        finally:
            browser.close()
