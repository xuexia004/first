"""Render the social card and home-screen icon from the app's own assets using Chromium."""
from base64 import b64encode
from pathlib import Path
import sys

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "public"


def uri(path, mime="image/svg+xml"):
    return f"data:{mime};base64," + b64encode(path.read_bytes()).decode("ascii")


if __name__ == "__main__":
    font = ROOT / "node_modules/@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2"
    lens = uri(PUBLIC / "lens.svg")
    hills = uri(PUBLIC / "hills.svg")
    html = f"""
    <html lang="zh-CN"><meta charset="utf-8">
    <style>
      @font-face {{ font-family: DM; font-weight: 100 1000; src: url({uri(font, "font/woff2")}) }}
      body {{ margin:0; color:#37291e; font: 500 31px DM,'Noto Sans CJK SC',sans-serif }}
      main {{ position:relative; padding:65px 78px; height:630px; box-sizing:border-box;
        background:linear-gradient(135deg,#fffaed,#ffdfb7); overflow:hidden }}
      main:before {{ content:""; position:absolute; inset:0;
        background: url({hills}) right bottom/2190px 304px no-repeat;
        mask-image:linear-gradient(transparent 51%, black 57%) }}
      header,h1,p {{ position:relative; margin:0 }}
      header {{ display:flex; align-items:center; gap:12px; font-weight:800; font-size:41px; letter-spacing:-1.8px }}
      h1 {{ font: 750 79px/1.4 DM,'Noto Serif CJK SC',serif; margin:32px 0 8px; letter-spacing:-2px }}
      h1 span {{ color:#b3461b }}
      p {{ color:#704328; letter-spacing:1px }}
      aside {{ width:180px; height:180px; background:#fff7ec; display:grid; place-items:center }}
    </style>
    <main><header><img src="{lens}" alt="" width="52" height="52">ContribLens</header>
    <h1>从第一条 <span>Issue</span> 开始</h1>
    <p>发现开源任务，读懂讨论，准备你的第一个 PR</p></main>
    <aside><img width="130" height="130" alt="ContribLens" src="{lens}"></aside></html>"""
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else "/usr/bin/chromium")
        page = browser.new_page(viewport={"width": 1200, "height": 810})
        page.set_content(html)
        page.evaluate('document.fonts.ready')
        page.locator('main').screenshot(path=PUBLIC / 'share.jpg', quality=90)
        page.locator('aside').screenshot(path=PUBLIC / 'apple-touch-icon.png')
        browser.close()
