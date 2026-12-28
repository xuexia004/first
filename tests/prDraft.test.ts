import test from 'node:test'
import assert from 'node:assert/strict'
import { bilingualDraft, currentReview, generatePR, reviewDraft } from '../src/prDraft.ts'
import type { Issue } from '../src/types.ts'
import type { Work } from '../src/workflow.ts'

const issue = { number: 32, title: 'Correct the sum' } as Issue
const marker = 'PRIVATE-LOG-TEST-ONLY'
const run: Work = {
  origin: 'docker',
  command: 'python -m unittest ' + marker,
  before: 'Exit 1\n' + marker,
  after: 'Exit 0\n' + marker,
  exits: { before: 1, after: 0 },
  outcome: 'pass',
  runVersion: 1,
}
const generated = generatePR(issue, run)
const edited = { body: generated.body + '\n\nReady for review.', bodyBasis: generated.basis }

test('only structured exit codes reach a generated PR, including after editing imported logs', () => {
  assert.match(generated.body, /Before: Exit 1/)
  assert.match(generated.body, /After: Exit 0/)
  for (const origin of ['docker', 'manual', undefined] as const) {
    for (const outcome of ['pass', 'fail', 'skip'] as const) {
      const draft = generatePR(issue, { ...run, origin, outcome })
      assert.equal(JSON.stringify(draft).includes(marker), false)
      if (origin !== 'docker') assert.doesNotMatch(draft.body, /Exit [01]/)
    }
  }
  const legacy = generatePR(issue, { ...run, exits: undefined, before: marker })
  assert.doesNotMatch(legacy.body, /Exit|PRIVATE/)
})

test('intact verification is rebased and manual notes survive a skip', () => {
  const work: Work = { ...run, origin: 'manual', outcome: 'skip', runVersion: 2, pr: edited }
  const current = reviewDraft(work, generatePR(issue, work))
  assert.equal(current.conflict, false)
  assert.equal(current.refreshed, true)
  assert.match(current.body, /Reported result: Skipped/)
  assert.match(current.body, /Ready for review./)
  assert.doesNotMatch(current.body, /Passed|PRIVATE|Exit 0/)
})

test('legacy logs and rewritten sections are held for private recovery, even on equivalent re-runs', () => {
  const rewritten = { ...edited, body: 'My custom test notes' }
  const current = reviewDraft({ ...run, pr: rewritten }, generated)
  assert.equal(current.body, rewritten.body)
  assert.equal(current.conflict, false)
  const newer = { ...run, runVersion: 2 }
  for (const pr of [{ body: marker }, rewritten]) {
    const draft = reviewDraft({ ...newer, pr }, generatePR(issue, newer))
    assert.equal(draft.conflict, true)
    assert.equal(draft.body, generated.body)
  }
})

test('an additional contradictory status line blocks the reviewed draft', () => {
  const pr = { ...edited, body: edited.body + '\nReported result: skipped' }
  assert.equal(reviewDraft({ ...run, pr }, generated).inconsistent, true)
})

const copy = {
  title: 'Sum the values', summary: 'Use sum instead of len.',
  titleZh: '计算数值总和', summaryZh: '使用 sum 替代 len。',
}

test('English and Chinese use the same structured evidence without private output or Chinese notes', () => {
  const task = { ...issue, title: '修复求和' }
  const work = { ...run, path: 'counter.py', summary: '对计数器求和' }
  const fallback = generatePR(task, work)
  assert.equal(fallback.needsEnglish, true)
  assert.doesNotMatch(fallback.title + fallback.body, /\p{Script=Han}/u)
  const pr = bilingualDraft(task, work, copy)
  assert.doesNotMatch(pr.title + pr.body, /\p{Script=Han}/u)
  assert.equal(pr.localReview.titleZh, copy.titleZh)
  assert.ok(pr.localReview.bodyZh.includes(copy.summaryZh))
  assert.ok(pr.localReview.bodyZh.includes('修改前退出码 1'))
  assert.ok(pr.localReview.bodyZh.includes('修改后退出码 0'))
  assert.ok(pr.body.includes('Before: Exit 1'))
  assert.ok(pr.body.includes('After: Exit 0'))
  for (const text of [pr.body, pr.localReview.bodyZh]) {
    assert.match(text, /counter\.py/)
    assert.match(text, /#32/)
    assert.ok(!text.includes(marker))
  }
  assert.equal(currentReview(pr.localReview, pr.title, pr.body), pr.localReview)
  assert.equal(currentReview(pr.localReview, pr.title + '!', pr.body), undefined)
  assert.equal(currentReview(pr.localReview, pr.title, pr.body + '!'), undefined)
})

test('changing evidence invalidates the translation and keeps the English AI summary', () => {
  const pr = bilingualDraft(issue, run, copy)
  const changed: Work = { ...run, pr, outcome: 'skip', origin: 'manual', runVersion: 2 }
  const next = reviewDraft(changed, generatePR(issue, changed))
  assert.ok(next.refreshed && !next.conflict)
  assert.ok(next.body.includes(copy.summary))
  assert.match(next.body, /Reported result: Skipped/)
  assert.equal(currentReview(pr.localReview, pr.title, next.body), undefined)
  const newPlan = { ...changed, summary: 'Different scope' }
  assert.equal(reviewDraft(newPlan, generatePR(issue, newPlan)).conflict, true)
})

test('a changed Chinese plan cannot be rebased into an older public draft', () => {
  const original = { ...run, pr: edited, summary: '新的中文修改计划' }
  const next = reviewDraft(original, generatePR(issue, original))
  assert.equal(next.conflict, true)
  assert.doesNotMatch(next.body, /新的中文修改计划/)
})
