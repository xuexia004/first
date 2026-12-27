import assert from 'node:assert/strict'
import test from 'node:test'
import { conflictFor, legacySnapshot, prefix, sameContent, sameIssue } from '../src/notes.ts'
import type { Note } from '../src/model'

const a = 'demo:owner/project#218'
const b = 'demo:owner/project#164'
const legacy = 'contriblens:v1:notes'
const first = { issue: { number: 218 }, draft: 'first', work: { step: 0 } } as Note
const second = { issue: { number: 164 }, draft: 'second' } as Note

class Memory {
  data = new Map<string, string>()
  get length() { return this.data.size }
  key(n: number) { return Array.from(this.data.keys())[n] ?? null }
  getItem(key: string) { return this.data.get(key) ?? null }
  setItem(key: string, value: string) { this.data.set(key, value) }
  removeItem(key: string) { this.data.delete(key) }
  clear() { this.data.clear() }
}

test('different tasks can be migrated from separate versions without erasing another tab’s changes', () => {
  const storage = new Memory()
  storage.setItem(legacy, JSON.stringify({ [a]: first, [b]: second }))
  const edited = { ...first, draft: 'updated' }
  storage.setItem(prefix + a, JSON.stringify(edited))
  const snapshot = legacySnapshot(storage)
  assert.deepEqual(snapshot.notes, { [a]: edited, [b]: second })
  assert.ok(storage.getItem(legacy))
  storage.setItem(prefix + a, JSON.stringify(first))
  snapshot.finish()
  assert.equal(storage.getItem(legacy), null)
  assert.equal(storage.getItem(prefix + a), JSON.stringify(first))
})

test('opening another workspace does not mask edits or produce spurious conflicts', () => {
  const reopened = { ...first, work: { step: 2 as const, touched: 'later' } }
  assert.ok(sameContent(first, reopened))
  const local = { ...first, draft: 'local' }
  const other = { ...first, draft: 'other' }
  assert.equal(conflictFor(a, first, local, reopened), undefined)
  assert.deepEqual(conflictFor(a, reopened, other, local), { id: a, remote: local })
  const third = { ...first, draft: 'third' }
  assert.deepEqual(conflictFor(a, local, other, third), { id: a, remote: third })
  assert.equal(conflictFor(a, third, other, third), undefined)
})

test('a stale deletion or resurrection also needs confirmation', () => {
  assert.deepEqual(conflictFor(a, { ...first, draft: 'old' }, undefined, first), { id: a, remote: first })
  assert.deepEqual(conflictFor(a, first, { ...first, draft: 'edited' }), { id: a, remote: undefined })
})

test('an interrupted migration retains the original for a retry', () => {
  const storage = new Memory()
  storage.setItem(legacy, JSON.stringify({ [a]: first, [b]: second }))
  legacySnapshot(storage)
  assert.deepEqual(legacySnapshot(storage).notes, { [a]: first, [b]: second })
  storage.setItem(legacy, '{')
  assert.throws(() => legacySnapshot(storage))
  assert.equal(storage.getItem(legacy), '{')
})

test('an unchanged JSONB round-trip does not block an open editor', () => {
  const roundTrip = { work: { touched: 'now', step: 2 as const }, issue: first.issue, draft: first.draft }
  assert.equal(sameContent(first, roundTrip), true)
  assert.equal(sameContent(first, { ...roundTrip, draft: 'another device' }), false)
})

test('verified evidence survives key reordering but expires on a changed PR or comment', () => {
  const issue = { ...first.issue, comments: 1, prs: [{ number: 19, title: 'A', url: '', state: 'open' as const }] }
  const reordered = { prs: [{ title: 'A', number: 19, state: 'open' as const, url: '' }], comments: 1, ...first.issue }
  assert.equal(sameIssue(issue, reordered), true)
  assert.equal(sameIssue(issue, { ...reordered, comments: 2 }), false)
  assert.equal(sameIssue(issue, { ...reordered, prs: [] }), false)
})
