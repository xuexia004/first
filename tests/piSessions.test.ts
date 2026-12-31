import assert from 'node:assert/strict'
import test from 'node:test'
import { chatKey, modelHistory, newThread, pageKey, sessionRef, sessionTurns, sharedMemory, threadList, threadPages, typedIssue } from '../src/piSessions.ts'

const a = 'demo:org/repo#3'
const b = 'org/repo#3'
const old = { q: 'old', answer: 'old reply', trace: [], mode: 'test' }
const one = { ...old, context: a, q: 'first' }
const two = { ...old, context: b, q: 'second' }

test('group pages under the right Issue without promoting page IDs to Issue IDs', () => {
  const first = newThread(a), second = newThread(a)
  assert.notEqual(first, second)
  assert.deepEqual(chatKey(first + ':p12'), { issue: a, thread: first, page: 12 })
  assert.equal(typedIssue(first), undefined)
  const pages = threadPages([first + ':p10', first, first + ':p2', first + ':p2', b, second, 'overview'], a)
  assert.deepEqual(pages.get(first), [0, 2, 10])
  assert.deepEqual(pages.get(second), [0])
  assert.equal(pages.size, 2)
  assert.equal(pageKey(first, 0), first)
  for (const key of [a + '~short', first + ':p0', first + ':p01', first + ':p10000', 'overview~' + 'a'.repeat(24)])
    assert.equal(chatKey(key), undefined)
})

test('only the first chat inherits legacy messages, and the model sees only its thread', () => {
  const thread = newThread(a)
  const rows = new Map([[a, [old]], [thread, [{ ...one, context: thread, q: 'next' }, one]],
    [pageKey(thread, 1), [{ ...one, context: thread, q: 'later' }]]])
  const chats = threadList(a, threadPages([...rows.keys()], a), key => rows.get(key) ?? [], [one, two])
  assert.deepEqual(chats.find(t => t.id === a)?.turns, [one, old])
  assert.deepEqual(chats.find(t => t.id === thread)?.turns.map(t => t.q), ['next', 'later'])
  assert.deepEqual(modelHistory(chats.flatMap(t => t.turns), thread, 'test').map(t => t.content),
    ['next', old.answer, 'later', old.answer])
})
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
