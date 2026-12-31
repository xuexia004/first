import assert from 'node:assert/strict'
import test from 'node:test'
import type { Issue } from '../src/types.ts'
import { HOUR, SIZE, sampleHours, shiftHours, readSample, startOfHour } from '../src/hourlyHeat.ts'

const hour = new Date(2026, 9, 10, 12, 0, 0).getTime()
const now = hour + 31 * 60_000

function issue(number: number, at: number, repo = 'sample/repo') {
  return { repo, number, updatedAt: new Date(at).toISOString() } as Issue
}

test('hourly samples ignore demos, future timestamps and duplicate Issues, and cover exactly 168 hours', () => {
  const inputs = [
    issue(1, now), issue(1, now - 1, 'SAMPLE/Repo'), issue(2, hour), issue(1, hour - 1, 'other/repo'),
    issue(3, now + 1), { ...issue(4, now), demo: true }, issue(5, hour - 167 * HOUR),
    issue(6, hour - 167 * HOUR - 1), { ...issue(7, now), updatedAt: 'broken' },
  ]
  const snapshot = sampleHours(undefined, inputs, now)
  assert.equal(startOfHour(now), hour)
  assert.equal(snapshot.counts.length, 168)
  assert.equal(snapshot.counts[0], 1)
  assert.deepEqual(snapshot.counts.slice(-2), [1, 2])
  assert.equal(snapshot.counts.reduce((a, b) => a + b), 4)
  assert.equal(JSON.stringify(snapshot).includes('repo'), false)
})

test('a manual refresh cannot rewrite the current hour even after reloading', () => {
  const first = sampleHours(undefined, [issue(1, now)], now)
  const loaded = readSample(JSON.stringify(first), now)
  assert.deepEqual(loaded, first)
  assert.equal(sampleHours(loaded, [issue(9, now), issue(5, now)], hour + HOUR - 1), loaded)
  const next = sampleHours(loaded, [issue(1, now), issue(7, hour + HOUR)], hour + HOUR)
  assert.deepEqual(next.counts.slice(-3), [0, 1, 1])
  assert.deepEqual(shiftHours(next, hour + 3 * HOUR).counts.slice(-4), [1, 1, 0, 0])
  assert.ok(shiftHours(first, hour + SIZE * HOUR).counts.every(n => !n))
})

test('ignore malformed, expired or future saved buckets', () => {
  const initial = shiftHours(undefined, now)
  const raw = JSON.stringify(initial)
  assert.equal(readSample(raw, hour - 1), undefined)
  assert.equal(readSample(raw, hour + SIZE * HOUR), undefined)
  for (const broken of [null, '{', '{}', JSON.stringify({ at: hour, counts: [1] }),
      JSON.stringify({ at: hour, counts: Array(SIZE).fill(-1) })]) {
    assert.equal(readSample(broken, now), undefined)
  }
})
