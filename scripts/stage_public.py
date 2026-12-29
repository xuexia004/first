"""Prepare a standalone Vercel deployment outside the repository, without user data."""
import argparse
from pathlib import Path
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[1]
FILES = (
    "requirements.txt", "server.py", "assistant_local.py", "github_search.py", "investigation.py",
    "lab.py", "pr_evidence.py", "backend/app.py", "backend/accounts.py", "backend/analytics.py",
    "backend/codegraph.py", "backend/discovery.py", "backend/stars.py", "backend/trends.py",
    "backend/github_setup.py", "backend/guard.py", "backend/models.py", "backend/local_accounts.py", "backend/bulletins.py",
    "backend/pages.py", "backend/projection.py", "backend/site.py", "backend/sync.py",
)


def stage(output: Path):
    if output.is_relative_to(ROOT) or (output.exists() and any(output.iterdir())):
        raise SystemExit("Use a new, empty directory outside the repository")
    if not (ROOT / "dist/index.html").is_file():
        raise SystemExit("Build with npm run build first")
    subprocess.run(["node", "scripts/check-frontend.mjs", "dist"], cwd=ROOT, check=True)
    (output / "backend").mkdir(parents=True)
    (output / "api").mkdir()
    (output / "public").mkdir()
    # Keep robots.txt and the sitemap together in FastAPI so they share the
    # canonical host. Only this public icon bypasses the application.
    shutil.copyfile(ROOT / "dist/lens.svg", output / "public/lens.svg")
    for file in FILES:
        shutil.copyfile(ROOT / file, output / file)
    shutil.copyfile(ROOT / "deploy/vercel/index.py", output / "api/index.py")
    shutil.copyfile(ROOT / "deploy/vercel/vercel.json", output / "vercel.json")
    shutil.copytree(ROOT / "dist", output / "dist")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    stage(parser.parse_args().output.resolve())
