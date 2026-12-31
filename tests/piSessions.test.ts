import assert from 'node:assert/strict'
import test from 'node:test'
import { modelHistory, sessionRef, sessionTurns, sharedMemory, typedIssue } from '../src/piSessions.ts'

const a = 'demo:org/repo#3'
const b = 'org/repo#3'
const old = { q: 'old', answer: 'old reply', trace: [], mode: 'test' }
const one = { ...old, context: a, q: 'first' }
const two = { ...old, context: b, q: 'second' }
test('read legacy conversation slices without including unbound turns or a different context in model requests', () => {
  const mixed = [old, one, two]
  assert.deepEqual(sessionTurns('overview', [], mixed), [old])
  const chat = sessionTurns(a, [old, two], mixed)
  assert.deepEqual(chat, [one, old])
  assert.deepEqual(modelHistory(chat, a, 'test').map(m => m.content), ['first', 'old reply'])
  assert.deepEqual(modelHistory([one, two], a, 'other'), [])
  assert.deepEqual(modelHistory([{ ...one, error: true }], a, 'test'), [])
})

test('remember only with explicit consent to the selected provider', () => {
  const memory = { text: 'Keep this private' }
  assert.equal(sharedMemory(memory, 'gemini'), undefined)
  assert.equal(sharedMemory({ ...memory, provider: 'openai' }, 'gemini'), undefined)
  assert.equal(sharedMemory({ ...memory, provider: 'openai' }, 'openai'), memory.text)
})

test('recognize GitHub Issues but never translate a PR or another host into an Issue', () => {
  assert.equal(typedIssue('https://github.com/Org/Repo/issues/3#issue-321'), b)
  assert.equal(typedIssue(' Org/Repo#3 '), b)
  for (const value of [a, 'https://github.com/Org/Repo/pull/3', 'https://example.com/Org/Repo/issues/3', 'org/..#1', 'org/repo#0']) {
    assert.equal(typedIssue(value), undefined)
  }
  assert.deepEqual(sessionRef(a), { repo: 'org/repo', number: 3, demo: true })
})
