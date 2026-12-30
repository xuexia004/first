import test from 'node:test'
import assert from 'node:assert/strict'
import { changeTracking, staleTracking, validTracking, type Tracked } from '../src/workflow.ts'

const current: Tracked = {
  number: 42, url: 'https://github.com/fixture/project/pull/42', title: 'Check trace count',
  state: 'open', updatedAt: '2026-02-01T00:00:00Z', comments: 3,
}
const older = { ...current, updatedAt: '2026-01-01T00:00:00Z', comments: 0 }
const newer = { ...current, updatedAt: '2026-03-01T00:00:00Z', comments: 4 }

test('reject old snapshots and never regress a merged PR', () => {
  const merged = { ...current, state: 'merged' as const }
  assert.ok(staleTracking(current, older))
  for (const next of [older, newer]) {
    const saved = { tracked: merged, memo: 'done' }
    assert.ok(staleTracking(merged, next))
    assert.equal(changeTracking(saved, next), saved)
  }
  assert.deepEqual(changeTracking({ tracked: current }, newer).tracked, newer)
  assert.deepEqual(changeTracking({ tracked: merged }, { ...newer, state: 'merged' }).tracked?.comments, 4)
})

test('switching PRs compares no timestamps across numbers and retains each memo', () => {
  const other = { ...older, number: 43, url: 'https://github.com/fixture/project/pull/43' }
  const switched = changeTracking({ tracked: { ...current, state: 'merged' }, memo: 'first' }, other)
  assert.equal(switched.tracked, other)
  assert.equal(switched.memo, undefined)
  assert.equal(changeTracking({ ...switched, memo: 'second' }, current).memo, 'first')
})

test('manual and Pi lookup both require the requested public PR and a valid timestamp and count', () => {
  assert.ok(validTracking(current, 'Fixture/Project', 42))
  for (const invalid of [{ number: 50 }, { url: current.url + '1' }, { comments: -1 }, { updatedAt: 'invalid' }])
    assert.ok(!validTracking({ ...current, ...invalid }, 'fixture/project', 42))
})
