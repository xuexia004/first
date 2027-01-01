"""Pure text checks for the workbench. Never import or execute submitted code."""

import ast
import difflib
import json
import re
import tomllib


TIMEOUT_DOC = """# Demo client

Use `DemoClient()` to start a session.
"""
TIMEOUT_EXAMPLE = """
The default timeout is 30 seconds. This session read timeout limits the wait for a response.
The HTTP connection timeout applies only when establishing a connection.

To override the session read timeout for a slow operation:

```python
client = DemoClient(timeout=60)
```
"""


def _number(value):
    if type(value) is not int or not 1 <= value <= 2_147_483_647:
        raise ValueError("请输入有效的示例编号。")
    return value


def _example(number, title):
    if not isinstance(title, str) or not title.strip() or len(title) > 300 or "\x00" in title:
        raise ValueError("示例标题应为 1 至 300 个字符。")
    title.encode("utf-8")
    if number == 218:
        return {
            "path": "docs/client.md",
            "original": TIMEOUT_DOC,
            "suggested": TIMEOUT_DOC + TIMEOUT_EXAMPLE,
            "command": "示例文档检查 · 会话读取与 HTTP 连接超时、默认值及覆盖示例",
        }
    title = " ".join(title.split())
    original = f"# Case {number}: {title}\n\nDocumentation exercise only.\n"
    return {
        "path": f"docs/cases/issue-{number}.md",
        "original": original,
        "suggested": original + (
            f"\n## Reproduction\nFollow the steps in issue #{number} on a clean checkout.\n"
            f"\n## Expected result\nVerify the requested behavior: {title}.\n"
        ),
        "command": "示例文档检查 · 复现步骤与预期结果两个小节（不验证功能）",
    }


def _run_example(number, text):
    # These are intentionally narrow checks of the teaching fixture, not SDK tests.
    if number == 218:
        default = re.search(r"\bdefault timeout is 30 seconds\b", text, re.I)
        override = re.search(r"^client = DemoClient\(timeout=([1-9]\d*)\)\s*$", text, re.M)
        failures = []
        if not default:
            failures.append("缺少示例约定的默认值说明（default timeout is 30 seconds）")
        if not re.search(r"\bsession read timeout\b[^.\n]*(?:response|read data)", text, re.I):
            failures.append("请说明会话读取超时限制等待响应的时间")
        if not re.search(r"\bHTTP connection timeout\b[^.\n]*(?:connect|establish)", text, re.I):
            failures.append("请说明 HTTP 连接超时限制建立连接的时间")
        if not override or override[1] != "60":
            failures.append("请按演练目标给出 client = DemoClient(timeout=60) 示例")
        success = "已找到默认 30 秒的说明和覆盖示例，以及会话读取与 HTTP 连接超时的说明。"
    else:
        failures = [
            f"缺少 {heading} 小节或正文"
            for heading in ("Reproduction", "Expected result")
            if not re.search(rf"^## {heading}\r?\n\s*[^#\s]", text, re.M)
        ]
        success = "复现步骤和预期结果两个小节均有正文。"
    return {
        "passed": not failures,
        "output": "仅检查内置示例文档。\n" + ("\n".join(failures) if failures else success),
    }


def validate_path(path):
    if (
        not isinstance(path, str) or not path or len(path) > 1024
        or re.search(r'[\\:\x00-\x1f\x7f]', path)
        or any(not part or part != part.strip() or part.endswith(".")
               or part.lower() == ".git" for part in path.split("/"))
    ):
        raise ValueError("请输入仓库内的相对文件路径，不得包含 .git、空段或上级目录。")
    path.encode("utf-8")


def _lines(text):
    if not isinstance(text, str) or "\x00" in text or len(text.encode("utf-8")) > 256_000:
        raise ValueError("仅支持不超过 256 KB 的 UTF-8 纯文本。")
    if text.count("\n") + int(not text.endswith("\n")) > 6000:
        raise ValueError("单个文件最多支持 6000 行。")
    # Git uses LF as its only line delimiter. Keep CRLF and unterminated lines intact.
    *lines, tail = text.split("\n")
    return [line + "\n" for line in lines] + ([tail] if tail else [])


def _diff(path, original, edited):
    changes = difflib.unified_diff(_lines(original), _lines(edited), f"a/{path}", f"b/{path}")
    patch, additions, removed = [], [], 0
    for i, line in enumerate(changes):
        if i >= 2:
            if line.startswith("+"):
                additions.append(line[1:])
            elif line.startswith("-"):
                removed += 1
        patch.append(line)
        if not line.endswith("\n"):
            patch.append("\n\\ No newline at end of file\n")
    return "".join(patch), additions, removed


def _invalid_constant(token):
    raise ValueError(f"JSON 不支持 {token}")


def _checks(path, edited, additions, removed):
    checks = []

    def check(name, passed, detail):
        checks.append({"name": name, "passed": passed, "detail": detail})

    changed = bool(additions or removed)
    check("文件变更", changed, f"新增 {len(additions)} 行，删除 {removed} 行。" if changed else "前后内容相同。")
    suffix = path.rsplit(".", 1)[-1].lower()
    if suffix in {"py", "pyi", "json", "toml"}:
        name = {"py": "Python", "pyi": "Python", "json": "JSON", "toml": "TOML"}[suffix]
        try:
            if name == "Python":
                ast.parse(edited.removeprefix("\ufeff"))
            elif name == "JSON":
                json.loads(edited, parse_constant=_invalid_constant)
            else:
                tomllib.loads(edited)
        except (SyntaxError, ValueError, RecursionError, OverflowError) as exc:
            check(f"{name} 语法", False, str(exc)[:300])
        else:
            check(f"{name} 语法", True, "静态解析成功，未执行文件内容。")

    # Both merge and diff3 conflicts have boundary markers. A lone ======= can underline a heading.
    conflict = re.search(r"^(?:<{7}|>{7})(?:\s|$)", edited, re.M)
    check("冲突标记", not conflict, "检测到合并冲突标记。" if conflict else "未发现常见合并冲突标记。")
    secret = re.search(
        r"-----BEGIN [ A-Z]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}"
        r"|\b(?:api[_-]?key|token|password|secret)[\"']?\s*[:=]\s*[\"'][^\r\n\"']{8,}[\"']",
        "".join(additions), re.I,
    )
    check("敏感信息", not secret, "新增行疑似含凭证，请移除并核实。" if secret else "新增行未匹配常见凭证格式。")
    return checks


def run_lab(payload):
    if not isinstance(payload, dict):
        raise ValueError("请输入 JSON 对象。")
    if payload.get("action") == "example":
        return _example(_number(payload.get("number")), payload.get("title"))
    if payload.get("action") != "check":
        raise ValueError("仅支持 example 和 check 操作。")
    path = payload.get("path")
    validate_path(path)
    original, edited = payload.get("original"), payload.get("edited")
    patch, additions, removed = _diff(path, original, edited)
    report = {
        "patch": patch, "added": len(additions), "removed": removed,
        "checks": _checks(path, edited, additions, removed),
    }
    if payload.get("example") is not None:
        number = _number(payload["example"])
        expected = _example(number, "Example")
        if path != expected["path"] or (number == 218 and original != TIMEOUT_DOC):
            raise ValueError("示例检查仅适用于对应的内置文档。")
        report["baseline"] = _run_example(number, original)
        report["result"] = _run_example(number, edited)
    return report
