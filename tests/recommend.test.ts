import assert from 'node:assert/strict'
import test from 'node:test'
import type { Issue } from '../src/types.ts'
import { category, draftText, prStatus, pullLabel, scoreParts } from '../src/recommend.ts'

const issue: Issue = {
  repo: 'example/sdk',
  number: 42,
  title: 'Document client timeout defaults',
  body: 'Are the default values documented?',
  labels: ['documentation', 'good first issue'],
  updatedAt: '2026-01-10T00:00:00Z',
  comments: 3,
  assignees: [],
  prs: [],
  prCheck: { timeline: 'complete', open: 'complete' },
  discussion: null,
  url: 'https://github.com/example/sdk/issues/42',
  language: 'Python',
}

test('a downstream PR alone does not mean someone is implementing the issue upstream', () => {
  const pr = { url: 'https://github.com/downstream/client/pull/31', number: 31, state: 'merged', title: 'CI' }
  const local = { ...pr, url: 'https://github.com/Example/SDK/pull/31' }
  assert.equal(pullLabel(issue, pr), 'downstream/client#31')
  assert.equal(pullLabel(issue, local), '#31')
  assert.equal(prStatus({ ...issue, prs: [pr] }), 'external')
  assert.equal(category({ ...issue, prs: [pr] }), 'discuss')
  assert.equal(category({ ...issue, prs: [pr, local] }), 'active')
})

test('an assignee or a linked PR takes precedence over uncertainty and labels', () => {
  assert.equal(category({ ...issue, assignees: ['dev'], prs: null }), 'active')
  const pr = {
    number: 8,
    title: 'Document timeouts',
    url: 'https://github.com/example/sdk/pull/8',
    state: 'open',
  }
  assert.equal(category({ ...issue, labels: ['question'], prs: [pr] }), 'active')
})

test('unknown PR status calls for discussion, unlike a known empty result', () => {
  assert.equal(category({ ...issue, prs: null }), 'discuss')
  assert.equal(category(issue), 'investigate')
})

test('only explicit discussion signals affect the category', () => {
  for (const label of ['type: Question', 'Discussion', 'needs-discussion', 'needs discussion']) {
    assert.equal(category({ ...issue, labels: [label] }), 'discuss')
  }
  assert.equal(category({ ...issue, labels: ['discussion resolved', 'bug'] }), 'investigate')
  assert.equal(category({ ...issue, demo: true, labels: ['question'] }), 'investigate')
  assert.equal(category({ ...issue, demo: true, labels: ['discussion'] }), 'discuss')
})

const now = Date.parse(issue.updatedAt)
test('the default profile scores a fresh beginner Python documentation task at 85', () => {
  const parts = scoreParts(issue, undefined, { now })
  assert.equal(parts.length, 6)
  assert.equal(
    parts.reduce((sum, part) => sum + part.points, 0),
    85,
  )
  assert.deepEqual(
    scoreParts({ ...issue, title: 'Explain retries', number: 99, assignees: ['dev'] }, undefined, { now }),
    parts,
  )
})

test('changing skills affects matches without changing the beginner signal', () => {
  const points = (skills: string[]) => scoreParts(issue, skills, { now }).map((part) => part.points)
  assert.deepEqual(points(['Go']), [0, 7, 16, 10, 0, 10])
  assert.deepEqual(points([' DOCS ']), [0, 19, 16, 10, 0, 10])
  assert.deepEqual(points(['python']), [30, 7, 16, 10, 0, 10])
  const tagged = { ...issue, labels: ['language: typescript', 'help wanted'] }
  assert.deepEqual(
    scoreParts(tagged, ['TypeScript'], { now }).map((part) => part.points),
    [30, 0, 12, 8, 0, 10],
  )
})

test('duplicate aliases and multiple beginner labels cannot inflate the score', () => {
  const manyLabels = { ...issue, labels: [...issue.labels, 'docs', 'help wanted'] }
  assert.deepEqual(scoreParts(manyLabels), scoreParts(issue))
  const mixed = { ...manyLabels, labels: [...manyLabels.labels, 'test', 'bug'] }
  const parts = scoreParts(mixed, ['Python', '文档', 'tests', 'bug'], {
    now,
    favorites: new Set([issue.repo]),
    timeBudget: 'short',
  })
  assert.equal(
    parts.reduce((sum, part) => sum + part.points, 0),
    100,
  )
})

test('the second paragraph offers a concrete action without claiming it was done', () => {
  const text = draftText({ ...issue, suggestion: ' document the timeout\ndefaults. ' })
  const paragraphs = text.split('\n\n')
  assert.equal(paragraphs.length, 3)
  assert.equal(paragraphs[1], 'I can document the timeout defaults.')
  assert.match(paragraphs[2], /anyone already working/)
  assert.doesNotMatch(text, /I (checked|verified|reproduced|confirmed)|no (open|linked)/i)
})

test('drafts use the title as a fallback, ask about unclear scope, and defer to active work', () => {
  const unknown = draftText({ ...issue, prs: null })
  assert.ok(unknown.split('\n\n')[1].includes(issue.title))
  assert.match(unknown, /clarify the preferred approach/)
  const active = draftText({ ...issue, assignees: ['dev'] })
  assert.match(active, /complement the existing work/)
  assert.doesNotMatch(active, /assign (?:this|me)|is anyone already working/i)
})

test('pending entries have their own evidence state until the timeline is read', () => {
  const pending = { ...issue, prs: null, pending: true, language: '' }
  assert.equal(category(pending), 'investigate')
  assert.equal(category({ ...pending, assignees: ['dev'] }), 'active')
  assert.equal(category({ ...pending, pending: false }), 'discuss')
  assert.equal(scoreParts(pending, ['SDK'])[0].points, 18)
  assert.equal(scoreParts(pending, ['Rust'])[0].points, 0)
})

test('a high match score is separate from linked and similar work', () => {
  const pr = { number: 10, title: 'Demo', state: 'open', url: 'https://github.com/example/sdk/pull/10' }
  const possible = { ...issue, possiblePrs: [pr] }
  assert.equal(prStatus(possible), 'similar')
  assert.equal(category(possible), 'discuss')
  assert.equal(category({ ...possible, prs: [pr] }), 'active')
  assert.deepEqual(scoreParts(possible), scoreParts(issue))
  assert.equal(prStatus({ ...issue, prCheck: undefined }), 'unknown')
  assert.equal(category({ ...issue, prCheck: undefined }), 'discuss')
  for (const open of ['limited', 'unavailable'] as const) {
    const partial = { ...issue, prCheck: { timeline: 'complete' as const, open } }
    assert.equal(prStatus(partial), 'unknown')
    assert.equal(prStatus({ ...partial, prs: [pr] }), 'linked')
  }
  assert.equal(prStatus(issue), 'clear')
  assert.equal(prStatus({ ...issue, demo: true, prCheck: undefined }), 'clear')
})

test('experience, time, recency and repository history affect different signals', () => {
  const complex = { ...issue, labels: ['advanced', 'bug'] }
  const a = scoreParts(complex, [], { experience: 'advanced', timeBudget: 'long', now })
  const b = scoreParts(complex, [], {
    experience: 'beginner',
    timeBudget: 'short',
    now: now + 99 * 86400000,
    favorites: new Set([issue.repo]),
  })
  assert.deepEqual(
    a.slice(2).map((p) => p.points),
    [16, 12, 0, 10],
  )
  assert.deepEqual(
    b.slice(2).map((p) => p.points),
    [2, 0, 10, 1],
  )
  assert.equal(scoreParts({ ...issue, demo: true }, [], { now })[5].points, 0)
})
