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
