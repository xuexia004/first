"""Cold Chromium runs against a running ContribLens instance. No user session or external benchmarks."""
import argparse
import json
from statistics import median
from playwright.sync_api import sync_playwright

OBSERVE = """
window.metrics = {lcp: 0, cls: 0}
new PerformanceObserver(entries => {
 for (const entry of entries.getEntries()) window.metrics.lcp = entry.startTime
}).observe({type:'largest-contentful-paint', buffered:true})
new PerformanceObserver(entries => {
 for (const e of entries.getEntries()) if (!e.hadRecentInput) window.metrics.cls += e.value
}).observe({type:'layout-shift', buffered:true})
"""
REPORT = """
() => {
 const nav = performance.getEntriesByType('navigation')[0]
 const resources = [nav, ...performance.getEntriesByType('resource')]
 return {
   ttfb_ms: Math.round(nav.responseStart),
   fcp_ms: Math.round(performance.getEntriesByName('first-contentful-paint')[0]?.startTime || 0),
   lcp_ms: Math.round(metrics.lcp),
   cls: +metrics.cls.toFixed(4),
   transferred_KiB: Math.round(resources.reduce((sum,r)=>sum+r.transferSize,0)/1024),
   body_KiB: Math.round(resources.reduce((sum,r)=>sum+r.encodedBodySize,0)/1024),
   requests: resources.length
 }
}
"""


def measure(browser, url, width):
    context = browser.new_context(viewport={"width": width, "height": 844}, locale="zh-CN")
    try:
        page = context.new_page()
        page.add_init_script(OBSERVE)
        page.goto(url, wait_until='domcontentloaded')
        page.locator('.issue').first.wait_for(timeout=35000)
        page.evaluate('document.fonts.ready')
        page.wait_for_timeout(1200)
        result = page.evaluate(REPORT)
        assert result['lcp_ms'] and result['fcp_ms']
        return result
    finally:
        context.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url', help='Use /?demo=1 for stable fixture data or / for live discovery')
    parser.add_argument('--chromium', default='/usr/bin/chromium')
    parser.add_argument('--runs', type=int, default=3)
    args = parser.parse_args()
    with sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=args.chromium)
        for width in (1440, 390):
            samples = [measure(browser, args.url, width) for _ in range(args.runs)]
            print(json.dumps({'width': width, 'median': {k: median(s[k] for s in samples) for k in samples[0]},
                              'samples': samples}), flush=True)
        browser.close()
