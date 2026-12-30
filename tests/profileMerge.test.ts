import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeProfileEdit } from '../src/profileMerge.ts'
import type { Profile } from '../src/accountData'

const empty: Profile = {
  skills: ['Go'], displayName: '', bio: '', experience: 'any', timeBudget: 'any',
}

test('offline profile and preference saves commute, even with untouched stale fields', () => {
  const bio = { bio: 'docs' }
  const prefs = { timeBudget: 'short' } as const
  for (const [first, second] of [[bio, prefs], [prefs, bio]]) {
    const a = mergeProfileEdit(empty, empty, first)
    const b = mergeProfileEdit(a.value, empty, { ...empty, ...second })
    assert.deepEqual(b.value, { ...empty, ...bio, ...prefs })
    assert.equal(b.other, undefined)
  }
})

test('two competing choices preserve changes to unrelated fields', () => {
  const latest = { ...empty, bio: 'first', skills: ['Rust'] }
  const { value, other } = mergeProfileEdit(latest, empty, {
    bio: 'second', displayName: 'Alice', skills: ['Go'],
  })
  assert.deepEqual(other, { ...latest, displayName: 'Alice' })
  assert.deepEqual(value, { ...other, bio: 'second' })
  assert.equal(mergeProfileEdit(latest, empty, { bio: 'first', skills: ['Rust'] }).other, undefined)
  assert.deepEqual(mergeProfileEdit(latest, latest, { bio: '' }).value, { ...latest, bio: '' })
})
