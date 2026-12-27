"""Print a read-only Markdown report for a public GitHub repository."""

import argparse

from server import ScanError, scan, valid_repo


def summary(repo):
    if not valid_repo(repo):
        raise ScanError(400, "请按 owner/repo 格式输入 GitHub 仓库名。")
    result = scan(repo)
    rows = result["issues"]
    lines = [f"## ContribLens · `{repo}`", "", f"{result['scannedAt']} · 本次窗口内 {len(rows)} 条开放 Issue", ""]
    for row in rows:
        # Keep untrusted titles in one code span. Construct links only from validated identifiers.
        title = " ".join(row["title"].split()).replace("`", "'")
        title = "".join(c for c in title if c.isprintable())[:180] or "无标题"
        number = int(row["number"])
        url = f"https://github.com/{repo}/issues/{number}"
        owners = f"{len(row['assignees'])} 位负责人" if row["assignees"] else "暂未指派"
        prs = "关联 PR 未能核实" if row["prs"] is None else f"{len(row['prs'])} 个关联 PR"
        if row.get("possiblePrs"):
            prs += " · 标题相似，待核实 " + "、".join(f"#{pr['number']}" for pr in row["possiblePrs"])
        if any(status != "complete" for status in row.get("prCheck", {}).values()):
            prs += " · 核查不完整"
        lines.append(f"- [#{number}]({url}) `{title}` · {owners} · {prs}")
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo", help="owner/repo")
    args = parser.parse_args()
    try:
        print(summary(args.repo))
    except ScanError as exc:
        parser.exit(1, f"扫描失败（{exc.status}）{exc}\n")


if __name__ == "__main__":
    main()
