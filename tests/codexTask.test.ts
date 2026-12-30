import assert from 'node:assert/strict'
import test from 'node:test'
import { makeTask, acceptCodex, taskContext } from '../src/codexTask.ts'
import { parseCodexResult } from '../src/codexResult.ts'
import { projectNote, mergeNote } from '../src/cloudSync.ts'
import { progress, generatePR, contributionReport, type Work } from '../src/workflow.ts'
import { patchHash } from '../src/verification.ts'
import type { Issue } from '../src/types.ts'

const issue: Issue = {
  number: 8, repo: 'org/app', title: 'Support more formats', body: 'Also accept CSV.', language: 'Python',
  updatedAt: '2026-01-01T12:00:00Z', comments: 1, labels: ['help'], assignees: [],
  prs: null, prCheck: { timeline: 'complete', open: 'limited' }, url: 'https://github.com/org/app/issues/8',
  discussion: [{ author: 'maintainer', body: 'Please add tests.', url: '' }],
}
const tree = { branch: 'main', ref: 'a'.repeat(40), paths: ['app.py'], truncated: false, guide: 'CONTRIBUTING.md' }
const acceptance = 'Test private-edge-case.'
const task = makeTask(issue, { path: 'other.py', original: 'private-code', before: 'private-log',
  summary: 'private-plans', pr: { memo: 'private-memo' } }, tree, acceptance, { items: [], incomplete: false })
const work: Work = { codex: { task, updatedAt: issue.updatedAt } }
const patch = 'diff --git a/app.py b/app.py\nindex 1234567..2345678 100644\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-private-code\n+new\n'
async function result() {
  return parseCodexResult(JSON.stringify({
    ...task, schema: 'contriblens.codex.result.v1', mode: 'codex',
    paths: ['app.py'], patch, patchSha256: await patchHash(patch),
    summary: '增加 CSV 支持', verification: 'Unconfirmed claim.',
    tests: [{ command: 'private-command', status: 'passed', detail: 'private-output' }], risks: ['private-risk'],
  }), task)
}

test('a large tree can fall back to root metadata without silently changing revision', async () => {
  const load = (ref: string) => taskContext(issue.repo, issue.number, tree.ref, async <T>(path: string) => {
    if (path.startsWith('context?')) throw Error('tree too large')
    assert.ok(path.includes('ref=' + tree.ref))
    return { ref, branch: 'main', path: '', entries: [
      { kind: 'file', name: 'CONTRIBUTING.md' }, { kind: 'symlink', name: 'link' },
    ] } as T
  })
  assert.deepEqual(await load(tree.ref), { ...tree, truncated: true, paths: ['CONTRIBUTING.md'] })
  await assert.rejects(load('b'.repeat(40)), /基线/)
})

test('a pinned handoff includes discussion and hints, never private notes or credentials', () => {
  assert.match(task.id, /^[a-f0-9]{32}$/)
  assert.notEqual(task.id, makeTask(issue, {}, tree, acceptance).id)
  assert.deepEqual(task.context.paths, ['other.py', 'app.py'])
  assert.match(task.prompt, /Please add tests/)
  assert.match(task.prompt, /referenceSearch/)
  assert.doesNotMatch(JSON.stringify(task), /private-(code|log|plans|memo)/)
  assert.throws(() => makeTask(issue, { ref: 'b'.repeat(40) }, tree, acceptance))
  assert.throws(() => makeTask({ ...issue, demo: true }, {}, tree, acceptance))
  assert.throws(() => makeTask(issue, {}, tree, 'ghp_' + 'x'.repeat(30)))
})

test('acceptance resets verification even on replacements and does not trust a passing report', async () => {
  const r = await result()
  const applied = { ...work, ...acceptCodex(work, r) }
  assert.deepEqual(progress(applied, [0,1,2], issue).slice(0,4), [true,true,false,false])
  assert.equal(applied.outcome, undefined)
  assert.equal(applied.publicVerification, undefined)
  const run: Work = { ...applied, before: 'old', command: 'test', after: 'new', outcome: 'pass' }
  assert.equal(progress(run, [0,1,2], issue)[3], false)
  run.publicVerification = 'One test passed.'
  assert.deepEqual(progress(run, [0,1,2], issue).slice(0,4), [true,true,true,true])
  assert.equal(progress(run, [0,1,2], { ...issue, updatedAt: 'new' })[3], false)
  assert.equal(progress({ ...run, ref: '0'.repeat(40) }, [0,1,2], issue)[3], false)
  const next = { ...run, ...acceptCodex(run, r) }
  assert.equal(next.runVersion, 2)
  assert.equal(next.outcome, undefined)
  assert.equal(next.before, undefined)
  assert.throws(() => acceptCodex(run, { ...r, id: '0'.repeat(32) }))
  assert.doesNotMatch(generatePR(issue, run).body, /private-|Unconfirmed|增加/)
  assert.doesNotMatch(contributionReport(issue, run, [0,1,2]), /private-(command|risk|output|edge-case)/)
})

test('handoff and test evidence are device-only and survive merging shared fields', async () => {
  const first = { ...work, ...acceptCodex({ ...work, summary: 'private-investigation' }, await result()) }
  const accepted = { ...first, ...acceptCodex(first, await result()) }
  assert.equal(accepted.codex?.previousSummary, 'private-investigation')
  assert.doesNotMatch(JSON.stringify(accepted.codex?.task), /private-investigation/)
  const note = { issue, work: accepted }
  const remote = projectNote(note)!
  assert.doesNotMatch(JSON.stringify(remote), /private-|Unconfirmed|codex/)
  assert.equal(mergeNote(note, remote)?.work?.codex?.task.id, task.id)
  assert.equal(mergeNote(undefined, remote)?.work?.codex, undefined)
})
