import assert from 'node:assert/strict'
import test from 'node:test'
import {
  issueQuery,
  joinQuery,
  personalQuery,
  searchIssues,
  splitQuery,
  validRepository,
} from '../src/search.ts'

const prefs = ['Python', 'TypeScript', '文档']

test('use one preferred language and one direction, with safe profile fallbacks', () => {
  assert.equal(personalQuery(prefs), 'language:Python label:documentation no:assignee')
  assert.equal(personalQuery(['RUST', '修复']), 'language:Rust label:bug no:assignee')
  assert.equal(personalQuery(['C++', 'build tools']), 'language:C++ label:"build tools" no:assignee')
  assert.equal(personalQuery(['repo:someone/private']), 'label:"good first issue" no:assignee')
  assert.equal(issueQuery('根据偏好推荐', prefs), personalQuery(prefs))
  assert.equal(issueQuery('帮我在 GitHub 上搜索适合我的 issue', prefs), personalQuery(prefs))
})

test('translate concrete requests to GitHub filters without losing topic keywords', () => {
  assert.deepEqual(splitQuery(issueQuery('帮我找适合新手的 Python 文档 issue', prefs)), {
    text: '',
    lang: 'Python',
    task: 'documentation',
    easy: true,
    free: false,
  })
  assert.deepEqual(splitQuery(issueQuery('搜索 MCP 相关的 Rust bug', prefs)), {
    text: 'MCP',
    lang: 'Rust',
    task: 'bug',
    easy: false,
    free: false,
  })
  assert.equal(issueQuery('Search GitHub: unassigned C++ bugs', prefs), 'no:assignee label:bug language:C++')
  assert.equal(issueQuery('搜索网络超时问题', prefs), '网络超时问题')
})

test('keep explicit syntax and quoted phrases intact, including when reopening a search', () => {
  const query = 'repo:owner/project -label:wontfix "docs" language:Go label:"good first issue" no:assignee'
  assert.equal(issueQuery('search GitHub: ' + query, prefs), query)
  assert.equal(joinQuery(splitQuery(query)), query)
  const compound = '(label:bug OR label:documentation) language:Rust'
  assert.equal(joinQuery(splitQuery(compound)), compound)
  assert.equal(joinQuery({ ...splitQuery('language:Rust'), text: 'language:C#' }), 'language:C#')
})

test('encode search qualifiers as one query parameter and report service errors', async (t) => {
  const query = 'C++ & C# label:"good first issue"'
  const data = { query, issues: [], total: 0, incomplete: false, scannedAt: '2026-02-01T07:00:00Z' }
  const request = t.mock.method(globalThis, 'fetch', async (url: string) => {
    const parsed = new URL(url, 'http://localhost')
    assert.equal(parsed.pathname, '/api/search')
    assert.deepEqual([...parsed.searchParams], [['q', query]])
    return Response.json(data)
  })
  assert.deepEqual(await searchIssues(query), data)
  request.mock.mockImplementation(async () => Response.json({ error: '请求频率超限' }, { status: 429 }))
  await assert.rejects(searchIssues(query), /请求频率超限/)
  await assert.rejects(searchIssues(' '), /输入关键词/)
  await assert.rejects(searchIssues('x'.repeat(257)), /256/)
  assert.equal(request.mock.callCount(), 2)
})

test('discard cancelled searches even if a result was already buffered', async (t) => {
  const controller = new AbortController()
  t.mock.method(globalThis, 'fetch', async () => {
    controller.abort()
    return Response.json({ issues: [] })
  })
  await assert.rejects(searchIssues('docs', controller.signal), { name: 'AbortError' })
})

test('reject invalid names and control characters while allowing grouped and quoted search', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ issues: [] }))
  for (const repo of ['bad', 'foo/bar/baz', 'owner/..', '-owner/x', 'foo/', '']) {
    assert.equal(validRepository(repo), false)
    await assert.rejects(searchIssues('repo:' + repo), /owner\/repo/)
  }
  await assert.rejects(searchIssues('a\u0000b'), /控制字符/)
  assert.equal(request.mock.callCount(), 0)
  await searchIssues('(repo:owner/project OR repo:"other/project.js") -repo:a/b "term repo:foo"')
  assert.equal(request.mock.callCount(), 1)
})
