import test from 'node:test'
import assert from 'node:assert/strict'
import { describe, graphMarkdown, guideEvidence, rankNodes, searchTerms, testCandidates } from '../src/graphLogic.ts'
import type { GraphNode, GraphReport } from '../src/graphTypes.ts'
import type { Issue } from '../src/types.ts'

const issue = { title: 'Check [link](https://example.com)', repo: 'a/b', number: 12,
  url: 'https://github.com/a/b/issues/12', body: 'When `read_tag` calls parseTag() it fails.' } as Issue
const root = { name: 'read_tag', id: 'a', kind: 'function', path: 'src/tags (api).py', line: 42 }
const other = { ...root, path: 'tests/test_tags.py', id: 'b' }
const helper = { ...root, name: 'resolve', id: 'c', line: 91 }
const edges = [{ from: 'a', to: 'c' }, { from: 'c', to: 'c' }]
const nodes = [other, root, helper]

test('user clues and quoted identifiers outrank prose, prefer source over tests and use new calls', () => {
  const terms = searchTerms(issue, 'parseTag', [])
  assert.deepEqual(terms.slice(0, 2), ['parseTag', 'read_tag'])
  const best = (ids: string[], pool: GraphNode[]) => rankNodes(pool, terms, [], ids, edges, issue.body)[0]
  assert.equal(best([], nodes), root)
  assert.equal(best(['a'], nodes), helper)
  assert.deepEqual(testCandidates(['tests/test_unrelated.py'], nodes, terms), [other.path])
  assert.deepEqual(testCandidates(['tests/test_tags.py'], [{ ...root, path: 'src/_tags.py' }], []), [other.path])
})

test('guide warnings distinguish restrictions, disclosure and no finding', () => {
  const check = (text: string) => guideEvidence('CONTRIBUTING.rst', 'https://github.com/a/b', text)
  const restricted = check('You must be assigned.\nWe do *not* accept\nexternal contributions.')
  assert.equal(restricted.line, 2)
  assert.match(restricted.caution, /限制外部投稿/)
  const disclosure = check('Policy\nAny content generated or significantly refined by AI must be disclosed as such.')
  assert.equal(disclosure.line, 2)
  assert.match(disclosure.caution, /披露 AI/)
  assert.equal(check('Contributions are welcome').caution, '')
})

test('the report cites the pinned revision, marks recursion and escapes untrusted markdown', () => {
  const ref = 'f'.repeat(40)
  const report = { index: { ref }, focusId: 'a', nodes, edges, examined: ['a','c'], steps: [],
    terms: [], tests: [], findings: [], limitations: [], analysis: 'a\n## Forged heading' } as unknown as GraphReport
  describe(report, issue)
  assert.ok(report.findings.some((line) => line.includes('自调用')))
  const md = graphMarkdown(issue, report)
  assert.ok(md.includes('/blob/' + ref + '/src/tags%20%28api%29.py#L42'))
  assert.ok(!md.includes('[link](') && !md.includes('\n## Forged heading'))
  const empty = { ...report, focusId: '', nodes: [], edges: [], examined: [] }
  describe(empty, issue)
  assert.match(empty.summary, /没有匹配/)
  const isolated = { ...report, focusId: 'b', findings: [], limitations: [] }
  describe(isolated, issue)
  assert.match(isolated.limitations.join(' '), /没有直接调用/)
})
