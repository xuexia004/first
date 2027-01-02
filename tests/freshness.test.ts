import test from 'node:test'
import assert from 'node:assert/strict'
import { evidenceChanged, invalidateEvidence, progress, timelinePulls } from '../src/workflow.ts'
import { relatedSource } from '../src/sourceLookup.ts'
import type { Issue } from '../src/types'
import type { Thread } from '../src/discovery'

const issue: Issue = {
  repo: 'org/demo', title: 'JSON loading', number: 69, body: 'Example', comments: 0, assignees: [], labels: [],
  prs: [], discussion: [], prCheck: { timeline: 'complete', open: 'complete' },
  url: 'https://github.com/org/demo/issues/69', language: 'Python', updatedAt: '2026-12-22T02:12:00Z',
}
const pull = { url: 'https://github.com/org/demo/pull/70', number: 70, title: 'Fix', state: 'open' }
const event = { kind: 'cross-referenced', url: pull.url, body: 'arbitrary', author: 'dev', createdAt: '', pull }
const thread = { ...issue, state: 'open', events: [event, event], partial: true, page: 2 } as Thread

test('a later PR on an unchanged issue invalidates approvals without touching work', () => {
  assert.equal(evidenceChanged(issue, thread), 'changed')
  assert.equal(timelinePulls(issue, thread).length, 1)
  const work = { step: 4 as const, before: 'red', after: 'green', pr: { body: 'edited' } }
  const next = invalidateEvidence({ issue, verified: [0, 1, 2], work }, 'changed', thread)
  assert.deepEqual(next.issue.prs, [pull])
  assert.deepEqual(next.verified, [])
  assert.deepEqual(next.work, { ...work, evidenceAlert: 'changed' })
  assert.equal(progress(work, [0, 1, 2], next.issue)[0], false)
  assert.equal(evidenceChanged({ ...issue, prs: [pull] }, thread), undefined)
  assert.equal(evidenceChanged(issue, { ...thread, updatedAt: '2026-11-01T00:00:00Z' }), undefined)
  assert.equal(evidenceChanged(issue, { ...thread, state: 'closed' }), 'closed')
  assert.equal(evidenceChanged({ ...issue, demo: true }, thread), undefined)
})

test('compare canonical PR URLs, never numbers, other Issues, or arbitrary text', () => {
  const known = { ...issue, prs: [pull] }
  const status = (url: string) => ({ ...thread, events: [{ ...event, url, pull: undefined }] })
  assert.equal(evidenceChanged(known, status('https://github.com/ORG/Demo/pull/70')), undefined)
  assert.equal(evidenceChanged(known, status('https://github.com/other/fork/pull/70')), 'changed')
  assert.equal(evidenceChanged(issue, status('https://github.com/org/demo/issues/70')), undefined)
  assert.equal(evidenceChanged(issue, status('https://example.com/org/demo/pull/70')), undefined)
  assert.equal(evidenceChanged(issue, { ...thread, events: [{ ...event, kind: 'commented' }] }), undefined)
  assert.equal(evidenceChanged(known, { ...thread, events: [] }), undefined)
})

test('fallback to root only for transient server failures and only at the requested revision', async () => {
  const ref = 'c'.repeat(40)
  for (const [status, retryLater] of [[403, false], [404, false], [409, false], [422, false], [429, false],
    [503, true], [503, false], [502, false]] as const) {
    let calls = 0
    const query = relatedSource('org/demo', 69, ref, async <T>(path: string) => {
      calls++
      assert.ok(path.includes('ref=' + ref))
      if (path.startsWith('context?')) throw Object.assign(Error('unavailable'), { status, retryLater })
      return { ref, path: '', entries: [] } as T
    })
    if (status >= 500 && !retryLater) {
      assert.equal((await query).ref, ref)
      assert.equal(calls, 2)
    } else {
      await assert.rejects(query, /unavailable/)
      assert.equal(calls, 1)
    }
  }
  await assert.rejects(relatedSource('org/demo', 69, ref, async <T>() => ({ ref: 'b'.repeat(40) } as T)), /基线/)
})
