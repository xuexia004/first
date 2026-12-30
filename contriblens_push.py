"""Publish a reviewed patch from a clean checkout to a new personal GitHub fork branch."""
import argparse
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path
from urllib.request import Request, urlopen

from contriblens_cli import MAX_PATCH, _patch_paths


def destination(upstream, fork, branch):
    if not re.fullmatch(r"[A-Za-z0-9-]{1,39}/[A-Za-z0-9_.-]{1,100}", upstream):
        raise ValueError("Invalid upstream")
    owner, name = upstream.split("/")
    if (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}", fork) or
            owner.lower() == fork.lower() or name in (".", "..")):
        raise ValueError("Choose a separate personal fork")
    if (not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}", branch)
            or ".." in branch or "//" in branch):
        raise ValueError("Invalid branch")
    full = f"{fork}/{name}"
    req = Request("https://api.github.com/repos/" + full, headers={"User-Agent": "ContribLens"})
    with urlopen(req, timeout=20) as res:
        info = json.load(res)
    if (info["full_name"].lower() != full.lower() or info["private"] or not info["fork"]
            or (info.get("parent") or {}).get("full_name", "").lower() != upstream.lower()
            or info["owner"]["type"] != "User" or info["default_branch"] == branch):
        raise ValueError("Expected a new branch on a public personal fork of the upstream")
    return f"https://github.com/{full}.git", f"{int(info['owner']['id'])}+{fork}@users.noreply.github.com"


def publish(args):
    env = {k: v for k, v in os.environ.items() if k.upper() not in {
        "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_AUTHOR_EMAIL",
        "GIT_AUTHOR_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_NAME",
    }}

    def git(*cmd, data=None):
        # Use the checkout's own line-ending rules for both status and apply --index.
        return subprocess.run(["git", *cmd], cwd=args.repo,
                              input=data, stdout=subprocess.PIPE, check=True, timeout=120, env=env).stdout

    with args.patch.open("rb") as stream:
        patch = stream.read(MAX_PATCH + 1)
    if hashlib.sha256(patch).hexdigest() != args.sha256:
        raise ValueError("Patch digest differs from the reviewed diff")
    paths = _patch_paths(patch)
    if git("rev-parse", "--show-prefix").strip() or git("status", "--porcelain"):
        raise ValueError("Run from a clean project root")
    if git("rev-parse", "HEAD").decode().strip() != args.base:
        raise ValueError("Checkout does not match the reviewed baseline")
    git("check-ref-format", "--branch", args.branch)
    git("apply", "--check", "--index", "-", data=patch)
    url, email = destination(args.upstream, args.fork, args.branch)
    ref = "refs/heads/" + args.branch
    if git("ls-remote", "--heads", url, ref):
        raise ValueError("Remote branch already exists. Check for a PR before continuing.")
    print(patch.decode("utf-8"))
    print(f"Publish {len(paths)} file(s) to {url} {ref} as {email}")
    message = args.message or input("Commit subject: ").strip()
    if not message.strip() or len(message.splitlines()) != 1:
        raise ValueError("Expected a single commit subject")
    if not args.confirm and input("Create the branch, commit and push? [y/N] ").lower() != "y":
        return
    if git("status", "--porcelain") or git("rev-parse", "HEAD").decode().strip() != args.base:
        raise ValueError("Checkout changed during review")
    git("switch", "-c", args.branch)
    git("apply", "--index", "-", data=patch)
    git("diff", "--cached", "--check")
    actual = git("diff", "--cached", "--name-only", "-z").decode().strip("\0").split("\0")
    if sorted(actual) != sorted(paths):
        raise ValueError("Staged files changed. Review the checkout before continuing.")
    tree = git("write-tree").strip()
    git("-c", "user.name=" + args.fork, "-c", "user.email=" + email, "commit", "-m", message)
    sha = git("rev-parse", "HEAD").decode().strip()
    if git("rev-parse", sha + "^{tree}").strip() != tree or git("rev-parse", sha + "^").decode().strip() != args.base:
        raise ValueError("Commit changed during review. No push was attempted.")
    git("push", url, sha + ":" + ref)
    if git("ls-remote", "--heads", url, ref).decode().split()[:1] != [sha]:
        raise ValueError("Unable to confirm the pushed SHA. Check GitHub before retrying.")
    print("Verified", sha)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--patch", type=Path, required=True)
    for option in ("sha256", "base", "branch", "fork", "upstream"):
        parser.add_argument("--" + option, required=True)
    parser.add_argument("--message")
    parser.add_argument("--confirm", action="store_true", help="Use only after reviewing the exact patch")
    try:
        publish(parser.parse_args())
    except (OSError, KeyError, subprocess.SubprocessError, ValueError) as exc:
        parser.exit(1, f"Stopped: {exc}\n")
