import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendPage, entries, markRead, messageLink, refreshSnapshot, statusOnly, unread, validPart,
  type Feedback, type Message,
} from '../src/feedback.ts'

const time = '2026-12-31T18:25:19Z'
const row: Message = {
  id: 2, author: 'dev', bot: false, association: 'MEMBER', createdAt: time, updatedAt: time, body: 'Landed',
}
const page = { items: [row], more: false }
const feed: Feedback = { issue: 1, parts: {
  issue: page,
  reply: page,
  review: { items: [{ ...row, state: 'COMMENTED', bot: true }], more: false },
  inline: { items: [{ ...row, path: 'test.ts', line: 3 }], more: false },
} }

test('distinct source identities, trusted permalinks and exact review states', () => {
  const snapshot = refreshSnapshot(undefined, feed, 10, true)
  const rows = entries(snapshot)
  assert.equal(rows.length, 4)
  assert.equal(new Set(rows.map(m => m.key)).size, 4)
  assert.deepEqual(rows.map(m => messageLink('a/b', 1, 40, m).split('/a/b/')[1]), [
    'issues/1#issuecomment-2', 'pull/40#issuecomment-2', 'pull/40#pullrequestreview-2', 'pull/40#discussion_r2',
  ])
  assert.equal(validPart({ ...page, items: [{ ...row, state: 'PENDING' }] }, 'review'), false)
  assert.equal(validPart({ ...page, items: [{ ...row, id: -5 }] }, 'reply'), false)
  assert.equal(validPart({ ...page, items: [{ ...row, updatedAt: 'invalid' }] }, 'issue'), false)
  assert.equal(validPart({ ...page, items: [{ ...row, path: 'abc', parent: -2 }] }, 'inline'), false)
})

test('read status is scoped to a source and edits are unread again, even on a closed PR', () => {
  const initial = refreshSnapshot(undefined, feed, 10, true)
  const read = markRead(initial, entries(initial).filter(m => m.source === 'reply'))
  assert.equal(entries(read).filter(m => unread(read, m)).length, 3)
  const failed = refreshSnapshot(read, { ...feed, parts: { ...feed.parts, reply: null } }, 20, true)
  assert.deepEqual(failed.failed, ['reply'])
  assert.equal(failed.parts.reply!.checked, 10)
  assert.equal(unread(failed, entries(failed).find(m => m.source === 'reply')!), false)
  const edited = { ...row, body: 'In release', updatedAt: '2027-01-01T01:01:00Z' }
  const next = refreshSnapshot(failed, { ...feed, parts: { ...feed.parts, reply: { items: [edited], more: false } } }, 30, true)
  assert.equal(entries(next)[0].source, 'reply')
  assert.ok(unread(next, entries(next)[0]))
  assert.equal(refreshSnapshot(next, feed, 29, true), next)
  const deleted = refreshSnapshot(next, { ...feed, parts: { ...feed.parts, reply: { items: [], more: false } } }, 40, true)
  assert.deepEqual(deleted.parts.reply!.items, [])
})

test('a review edited without updated_at is unread once, including old read markers', () => {
  function reviews(body: string, state = 'COMMENTED'): Feedback {
    return { ...feed, parts: { ...feed.parts, review: { items: [{ ...row, body, state }], more: false } } }
  }
  const initial = refreshSnapshot(undefined, reviews('Looks good.'), 10, true)
  const current = markRead(initial, entries(initial))
  const legacy = { ...current, read: { ...current.read, 'review:2': time + '/COMMENTED' } }
  const pending = (s: typeof current) => entries(s).filter(m => unread(s, m)).map(m => m.key)
  const change = 'Please also cover the timeout before merging.'
  const edited = reviews(change)
  for (const saved of [current, legacy]) {
    assert.deepEqual(pending(saved), [])
    assert.deepEqual(pending(refreshSnapshot(saved, reviews('Looks good.'), 11, true)), [])
    const changed = refreshSnapshot(saved, edited, 12, true)
    assert.deepEqual(pending(changed), ['review:2'])
    assert.deepEqual(pending(saved), [])
    const read = markRead(changed, entries(changed))
    assert.ok(!JSON.stringify(read.read).includes(change))
    const reopened = refreshSnapshot(structuredClone(read), edited, 13, true)
    assert.deepEqual(pending(reopened), [])
    assert.deepEqual(pending(refreshSnapshot(reopened, reviews(change, 'CHANGES_REQUESTED'), 14, true)), ['review:2'])
  }
})

test('overlapping pages compare edits to the prior body, including same-length text', () => {
  const review = { ...row, state: 'COMMENTED', body: '可以合并' }
  const initial = refreshSnapshot(undefined, { issue: 1, parts: {
    review: { items: [review], more: true },
  } }, 10, true)
  const legacy = { ...initial, read: { 'review:2': time + '/COMMENTED' } }
  const edited = appendPage(legacy, 'review', 2, { items: [{ ...review, body: '暂缓合并' }], more: false })
  assert.equal(unread(edited, entries(edited)[0]), true)
})

test('a change beyond a truncated preview also marks a review unread', () => {
  const review = { ...row, state: 'COMMENTED', body: 'x'.repeat(12000), truncated: true }
  function data(tailHash?: string): Feedback {
    return { issue: 1, parts: { review: { items: [{ ...review, tailHash }], more: false } } }
  }
  const old = refreshSnapshot(undefined, data(), 1, true)
  const saved = { ...old, read: { 'review:2': time + '/COMMENTED' } }
  const same = refreshSnapshot(saved, data('a'.repeat(64)), 2, true)
  assert.equal(unread(same, entries(same)[0]), false)
  const edited = refreshSnapshot(same, data('b'.repeat(64)), 3, true)
  assert.equal(unread(edited, entries(edited)[0]), true)
})

test('long histories merge overlapping pages, stop before cached last page and keep discussions local', () => {
  const first = refreshSnapshot(undefined, { issue: 1, parts: {
    issue: { items: [row, { ...row, id: 4 }], more: true, last: 3 },
  } }, 1, false)
  const middle = appendPage(first, 'issue', 2, { items: [row, { ...row, id: 3 }], more: true })
  assert.equal(middle.parts.issue?.more, false)
  assert.deepEqual(entries(middle).map(m => m.id), [4, 3, 2])
  assert.equal(appendPage(middle, 'issue', 2, page), middle)
  assert.deepEqual(middle.failed, [])
  const status = { number: 40, title: 'Title', url: 'https://github.com/a/b/pull/40', state: 'closed' as const, updatedAt: time, comments: 1 }
  const response = { ...status, feedback: feed, reviews: [row] }
  assert.deepEqual(statusOnly(response), status)
})
