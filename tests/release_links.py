"""Check public FastAPI pages, assets and metadata without signing in or contacting GitHub."""
import argparse
from urllib.parse import urlsplit
from xml.etree import ElementTree

from playwright.sync_api import sync_playwright


def check(browser, base_url, expected_origin):
    page = browser.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('requestfailed', lambda r: errors.append((r.url, r.failure)))
    page.on('response', lambda r: errors.append((r.url, r.status))
            if r.status >= 400 and r.url != base_url + '/missing-release-page' else None)

    def local_only(route):
        url = route.request.url
        if url.split('?')[0] == base_url + '/api/discover':
            return route.fulfill(json={'issues': []})
        if url == base_url + '/api/session':
            return route.fulfill(json={'configured': False, 'user': None})
        if url.startswith(base_url + '/') and route.request.method == 'GET' and '/api/' not in url:
            return route.continue_()
        errors.append(url)
        route.abort()

    page.route('**/*', local_only)

    def get(path, mime, status=200):
        response = page.request.get(base_url + path, max_redirects=0)
        assert response.status == status, (path, response.status)
        if mime:
            assert response.headers['content-type'].startswith(mime), (path, mime)
            assert response.body(), path
        return response

    for alias, dest in [('/privacy', '/privacy.html'), ('/terms', '/terms.html'), ('/favicon.ico', '/lens.svg')]:
        assert get(alias, None, 308).headers['location'] == dest, alias
    get('/lens.svg', 'image/svg+xml')
    get('/apple-touch-icon.png', 'image/png')
    get('/share.jpg', 'image/jpeg')
    robots = get('/robots.txt', 'text/plain').text().splitlines()
    assert 'User-agent: *' in robots
    sitemap = ElementTree.fromstring(get('/sitemap.xml', 'application/xml').body())
    locations = [entry.text for entry in sitemap.findall('.//{http://www.sitemaps.org/schemas/sitemap/0.9}loc')]
    pages = {'/', '/privacy.html', '/terms.html'}
    canonical = page.locator('link[rel=canonical]')
    links = set()
    for path in ('/', '/privacy.html', '/terms.html', '/missing-release-page', '/?demo=1'):
        response = page.goto(base_url + path)
        missing = path == '/missing-release-page'
        assert response.status == (404 if missing else 200), (path, response.status)
        assert 'text/html' in response.headers['content-type']
        assert 'ContribLens' in page.title() and page.locator('meta[name=description]').get_attribute('content')
        assert page.locator('link[rel=icon]').get_attribute('href') == '/lens.svg'
        if path == '/':
            origin = canonical.get_attribute('href').rstrip('/')
            parts = urlsplit(origin)
            assert parts.netloc and not parts.path and (parts.scheme == 'https' or
                (parts.scheme == 'http' and parts.hostname in ('localhost', '127.0.0.1', '::1'))), origin
            if expected_origin:
                assert expected_origin == origin, origin
            assert 'Sitemap: ' + origin + '/sitemap.xml' in robots
            assert sorted(locations) == sorted(origin + p for p in pages), locations
            meta = page.locator('meta').evaluate_all('''tags => Object.fromEntries(
                tags.map(t => [t.getAttribute("property") || t.name, t.content]))''')
            assert meta['og:url'] == origin + '/'
            assert meta['og:image'] == meta['twitter:image'] == origin + '/share.jpg'
            assert meta['og:title'] and meta['og:description'] and meta['og:image:alt'] and meta['twitter:image:alt']
            assert meta['og:image:type'] == 'image/jpeg' and meta['twitter:card'] == 'summary_large_image'
            assert [meta['og:image:width'], meta['og:image:height']] == ['1200', '630']
            assert page.locator('link[rel=apple-touch-icon]').get_attribute('href') == '/apple-touch-icon.png'
            for src, size in [('/share.jpg', [1200, 630]), ('/apple-touch-icon.png', [180, 180])]:
                assert page.evaluate("""async src => {
                    const image = new Image(); image.src = src; await image.decode()
                    return [image.naturalWidth, image.naturalHeight]
                }""", src) == size, src
        if path in pages:
            assert canonical.get_attribute('href') == origin + path, path
            assert ('noindex' in page.locator('meta[name=robots]').get_attribute('content')) == ('Disallow: /' in robots)
        if missing:
            assert '404' in page.locator('main').inner_text()
            assert 'noindex' in page.locator('meta[name=robots]').get_attribute('content')
        page.locator('footer a').first.wait_for()
        assert page.locator('img').count() > 0 and page.locator('img:not([alt])').count() == 0, path
        assert page.locator('img').evaluate_all('images => images.every(img => img.complete && img.naturalWidth)'), path
        targets = set(page.locator('a[href]').evaluate_all('anchors => anchors.map(a => a.getAttribute("href"))'))
        assert pages - {'/'} <= targets, path
        if path not in ('/', '/?demo=1'):
            assert '/' in targets, path
        for href in targets:
            if href.startswith(('https://docs.github.com/', 'mailto:')):
                continue
            assert href in pages, (path, href)
            links.add(href)
    assert links == pages and not errors, (links, errors)
    print(f'PASS public links, 404, icons, images, OG, robots and sitemap ({origin})')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('base_url', help='FastAPI service, e.g. http://127.0.0.1:3310')
    parser.add_argument('--origin', help='Expected canonical APP_ORIGIN when testing through a proxy')
    parser.add_argument('--chromium', default='/usr/bin/chromium')
    args = parser.parse_args()
    with sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=args.chromium)
        try:
            check(browser, args.base_url.rstrip('/'), args.origin)
        finally:
            browser.close()
