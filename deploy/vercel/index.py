"""Public Vercel function. Shared users may browse GitHub without any private setup endpoints."""
import os

from backend.app import create_app

# This deployment is served behind Vercel's HTTPS edge. Keep owner registration,
# embedded reports and the local model service on the self-hosted installation.
for key in ("GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "DATABASE_URL", "GITHUB_APP_SETUP_DIR",
            "CONTRIBLENS_ANALYTICS_DB", "CONTRIBLENS_OWNER_REPORT",
            "CONTRIBLENS_TRUSTED_PROXY", "CONTRIBLENS_OLLAMA_MODEL"):
    os.environ.pop(key, None)

os.environ["CODEGRAPH_DISABLED"] = "1"
host = os.getenv("VERCEL_PROJECT_PRODUCTION_URL") or os.getenv("VERCEL_URL")
if host and not os.getenv("APP_ORIGIN"):
    os.environ["APP_ORIGIN"] = "https://" + host
if os.getenv("APP_ORIGIN", "").startswith("https://"):
    os.environ["CONTRIBLENS_HTTPS_EDGE"] = "1"

app = create_app()
