"""Create a local Compose environment without printing secrets or replacing an existing file."""
import os
from pathlib import Path
import secrets

root = Path(__file__).resolve().parents[1]
content = (root / ".env.example").read_text(encoding="utf-8")
for variable in ("POSTGRES_PASSWORD", "APP_DB_PASSWORD"):
    content = content.replace(variable + "=\n", variable + "=" + secrets.token_hex(32) + "\n")
try:
    fd = os.open(root / ".env", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
except FileExistsError:
    raise SystemExit(".env 已存在，保留现有配置。")
with os.fdopen(fd, "w", encoding="utf-8") as env:
    env.write(content)
print("已生成 .env 和独立数据库密码。请在本机保管此文件。")
