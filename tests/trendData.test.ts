import assert from 'node:assert/strict'
import test from 'node:test'
import { cachedBoard, freshBoard, ranking, readBoard, saveBoard, type TrendOptions } from '../src/trendData.ts'

const options: TrendOptions = { metric: 'total', days: 7, multi: true }
const { key } = ranking(options)
const project = { repo: 'owner/project', language: 'Python', description: 'Docs', stars: 503, forks: 0, pushed: '2026-01-01' }
const raw = { items: [project], partial: true, more: false }

test('ranked repository requests isolate pages, languages and ranges from event metrics', () => {
  assert.equal(key, 'repositories?sort=stars&page=1&stars=10000')
  assert.equal(ranking({ ...options, range: '', page: 83 }).key, 'repositories?sort=stars&page=83')
  assert.equal(ranking({ ...options, language: 'C++', range: '100..999', page: 2 }).key,
    'repositories?sort=stars&page=2&language=C%2B%2B&q=stars%3A100..999')
  assert.equal(ranking({ ...options, language: 'not-supported', range: 'stars:1 is:private', page: -1 }).key, key)
  assert.equal(ranking({ ...options, language: 'Go', range: '100000', metric: 'stars' }).key,
    'trends?days=7&metric=stars')
  assert.equal(ranking({ ...options, metric: 'issues', multi: false }).key, 'trends?days=7&metric=issues')
})

test('only valid public names, counts and matching event windows can enter a ranking', () => {
  assert.deepEqual(readBoard(key, raw), { ...raw, metric: 'total' })
  for (const invalid of [{ repo: 'https://wrong.example/owner/project' }, { stars: -1 }, { forks: '123' }]) {
    assert.throws(() => readBoard(key, { items: [{ ...project, ...invalid }] }))
  }
  const week = { metric: 'stars', days: 7, endAt: '2026-01-01',
    items: [{ repo: 'owner/project', count: 21, actors: 9, bins: [0, 1, 2, 3, 4, 5, 6] }] }
  assert.deepEqual(readBoard('trends?days=7&metric=stars', week), week)
  assert.throws(() => readBoard('trends?days=1&metric=stars', week))
  assert.throws(() => readBoard('trends?days=7&metric=issues', week))
})

test('public snapshots age into a fallback before expiring and have a bounded working set', t => {
  const now = Date.now()
  const time = t.mock.method(Date, 'now', () => now)
  const entry = saveBoard(key, readBoard(key, raw))
  assert.ok(freshBoard(entry))
  time.mock.mockImplementation(() => now + 120000)
  assert.equal(freshBoard(entry), false)
  assert.equal(cachedBoard(key), entry)
  time.mock.mockImplementation(() => now + 6 * 3600000)
  assert.equal(cachedBoard(key), undefined)
  for (let page = 1; page <= 9; page++) saveBoard(ranking({ ...options, page }).key, entry.board)
  assert.equal(cachedBoard(key), undefined)
  assert.ok(cachedBoard(ranking({ ...options, page: 2 }).key))
})
