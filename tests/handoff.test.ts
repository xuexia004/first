import test from 'node:test'
import assert from 'node:assert/strict'
import { handoff, resumeWeb, webPatch } from '../src/handoff.ts'
import { parseCodexResult } from '../src/codexResult.ts'
import { acceptCodex, type CodexWork } from '../src/codexTask.ts'
import { importedTestGap, patchHash, verificationSummary } from '../src/verification.ts'
import { preparationGap, switchFile, type Work, workFiles } from '../src/workflow.ts'

const task: CodexWork['task'] = {
  schema: 'contriblens.codex.task.v1', id: '1'.repeat(32), baseSha: '2'.repeat(40), repo: 'org/project',
  issue: 3, baseBranch: 'main', title: 'Issue', acceptance: 'add tests', prompt: 'do this',
  context: { url: '', updatedAt: 'today', guide: null, paths: [], truncated: false },
}
const initial = '--- a/client.py\n+++ b/client.py\n@@ -1 +1 @@\n-old\n+new\n'
const check = { patch: initial, added: 1, removed: 1, checks: [] }
const start: Work = { ref: task.baseSha, summary: 'PRIVATE', command: 'PRIVATE', before: 'PRIVATE', check }
const patch = [
  'diff --git a/client.py b/client.py', 'index abcd..def0 100644', '--- a/client.py', '+++ b/client.py',
  '@@ -1,2 +1,2 @@', ' first\r', '-old', '\\ No newline at end of file', '+new', '\\ No newline at end of file',
  'diff --git a/test.sh b/test.sh', 'new file mode 100755', 'index 0000..abcd',
  '--- /dev/null', '+++ b/test.sh', '@@ -0,0 +1 @@', '+test',
  'diff --git a/stale b/stale', 'deleted file mode 100644', 'index abcd..0000',
  '--- a/stale', '+++ /dev/null', '@@ -1 +0,0 @@', '-old', '',
].join('\n')

async function returned(): Promise<Work> {
  const codex = await handoff(task, start, check)
  const data = { ...task, schema: 'contriblens.codex.result.v1', mode: 'codex', patch,
    patchSha256: await patchHash(patch), paths: ['client.py', 'test.sh', 'stale'], summary: '修改',
    tests: [{ stage: 'baseline', command: 'test', status: 'failed', detail: 'before' },
      { stage: 'regression', command: 'test', status: 'passed', detail: 'after' }], verification: '', risks: [] }
  const result = await parseCodexResult(JSON.stringify(data), task)
  assert.equal(result.tests[0].stage, 'baseline')
  await assert.rejects(parseCodexResult(JSON.stringify({ ...data,
    tests: [{ ...data.tests[0], stage: 'wrong' }] }), task))
  return { ...start, ...acceptCodex({ ...start, codex }, result) }
}

test('handoff stores prior evidence only on device and binds the initial patch', async () => {
  const c = await handoff(task, start, check)
  assert.equal(c.task.initialSha256, await patchHash(initial))
  assert.equal(c.prior?.before, 'PRIVATE')
  assert.ok(!JSON.stringify(c.task).includes('PRIVATE'))
  await assert.rejects(handoff(task, { ...start, ref: 'wrong' }, check))
  await assert.rejects(handoff(task, start, { ...check, checks: [{ name: '敏感信息', passed: false, detail: '' }] }))
})

test('resume pinned files without losing CRLF, no-final-newline or add/delete semantics', async () => {
  const w = await returned()
  assert.equal(w.outcome, undefined)
  assert.equal(w.publicVerification, undefined)
  const files = await resumeWeb(w, async (path, ref) => {
    assert.equal(ref, task.baseSha)
    assert.notEqual(path, 'test.sh')
    return { path, content: path === 'stale' ? 'old\n' : 'first\r\nold', url: '' }
  })
  assert.equal(files.edited, 'first\r\nnew')
  const [, added, deleted] = workFiles(files)
  assert.equal(added.edited, 'test\n')
  assert.equal(deleted.edited, '')
  assert.ok(webPatch(added, initial, true).includes('new file mode 100755\n--- /dev/null\n+++ b/test.sh'))
  assert.ok(webPatch(deleted, initial, true).includes('deleted file mode 100644\n--- a/stale\n+++ /dev/null'))
  assert.equal(switchFile(files, added).fileChange, 'add-x')
  await assert.rejects(resumeWeb(w, async path => ({ path, content: 'wrong', url: '' })), /不一致/)
  await assert.rejects(resumeWeb({ ...w, check }, async () => assert.fail()), /已变化/)
})

test('three of four shows the remaining public field and never exposes raw logs', async () => {
  const w: Work = { ...await returned(), before: 'PRIVATE', after: 'PRIVATE', command: '/private/path',
    outcome: 'pass', origin: 'docker', exits: { before: 1, after: 0 } }
  assert.deepEqual(preparationGap(w, [true, true, true, false]), [3, '补充英文公开验证摘要', 'public-verification'])
  assert.match(verificationSummary(w)!, /exit code 1/)
  assert.doesNotMatch(verificationSummary(w)!, /private/i)
  assert.equal(verificationSummary({ ...w, outcome: 'fail' }), undefined)
  assert.equal(importedTestGap({ ...w, after: '# tests 0\n# pass 0' }), 'empty')
  assert.equal(importedTestGap({ ...w, after: 'ℹ tests 2\nℹ pass 0\nℹ skipped 2' }), 'skipped')
  assert.equal(verificationSummary({ ...w, after: '# tests 0' }), undefined)
})
