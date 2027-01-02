import assert from 'node:assert/strict'
import test from 'node:test'
import { parseRun, patchHash, downloadName, verificationSummary } from '../src/verification.ts'
import { sourceRequest } from '../src/sourceRequest.ts'
import { bilingualDraft, generatePR, reviewDraft } from '../src/prDraft.ts'
import { progress, recheckedWork, type Work } from '../src/workflow.ts'
import type { Issue } from '../src/types.ts'

const issue = { repo: 'user/repo', number: 3, title: 'cli' } as Issue
test('public summary includes regression facts from the run, never private commands or log text', async () => {
  const patch = 'test patch'
  const work = { ref: 'b'.repeat(40), check: { patch, checks: [], added: 0, removed: 0 } }
  const run = (output: string, passed: boolean) => ({
    output, passed, exitCode: passed ? 0 : 1, assertions: [{ name: 'private assertion', passed }],
  })
  const changed = await parseRun(JSON.stringify({
    version: 2, command: "python -B 'C:\\private folder\\run.py'", commit: work.ref, patchSha256: await patchHash(patch),
    baseline: run('FAIL private JSONDecodeError Unexpected UTF-8 BOM\nIndependent JSON checks: 14/18\r\nRan 12 tests in 0.08s\r\n\r\nOK\r\n', false),
    result: run('Independent JSON checks: 18/18\r\nRan 14 tests in 0.02s\r\n\r\nOK\r\nghp_private', true),
  }), work)
  const publicText = verificationSummary(changed)!
  assert.match(publicText, /python -B/)
  assert.match(publicText, /unexpected UTF-8 BOM/)
  assert.match(publicText, /14\/18.*\n\n.*18\/18/)
  assert.match(publicText, /14 tests \(OK\)/)
  assert.doesNotMatch(publicText, /private|ghp_|run\.py|C:\\/)
  assert.equal(verificationSummary({ ...changed, origin: 'manual' }), undefined)
  assert.match(verificationSummary({ ...changed, command: 'python -B -m unittest discover -s tests -v' })!,
    /unittest discover -s tests -v/)
})

test('public verification counts skips, does not interpret zero exit as a reproduced failure', () => {
  const work: Work = { origin: 'docker', outcome: 'pass', exits: { before: 0, after: 0 }, before: 'Exit 0',
    command: 'pytest -q --token private', after: '===== 7 passed, 2 skipped in 0.48s =====' }
  const text = verificationSummary(work)!
  assert.match(text, /7 passed, 2 skipped/)
  assert.doesNotMatch(text, /failed|private|token/)
  assert.equal(verificationSummary({ ...work, after: '2 skipped in 0.05s' }), undefined)
  assert.match(verificationSummary({ ...work, before: 'Exit 0\n✗ private', after: 'ℹ tests 4\nℹ pass 3\nℹ skipped 1' })!,
    /assertion failed.*\n\n.*3\/4 Node tests passed \(1 skipped\)/)
  assert.match(verificationSummary({ ...work, after: 'Ran 12 tests in 1s\nOK (skipped=1)' })!, /1 skipped/)
})
test('checking an untouched active file preserves evidence only for the same revision, diff and baseline', () => {
  const check = { patch: 'README change', checks: [], added: 1, removed: 0 }
  for (const origin of ['manual', 'local', 'docker'] as const) {
    const work: Work = { ref: 'a', path: 'trace.py', original: 'text', check, origin,
      otherFiles: [{ path: 'README.md', original: 'old', edited: 'new' }],
      command: 'test', before: 'missing', after: 'verified', outcome: 'pass',
      publicVerification: 'Passed.', exits: { before: 1, after: 0 } }
    const selected = { ...work, edited: work.original }
    assert.deepEqual(recheckedWork(work, selected, { ...check }), selected)
    for (const changed of [{ ref: 'b' }, { command: 'other' }, { before: 'new' }, { patch: 'other diff' }]) {
      const result = recheckedWork(work, { ...selected, ...changed }, { ...check, ...changed })
      for (const field of ['outcome', 'origin', 'after', 'publicVerification', 'exits'] as const)
        assert.equal(result[field], undefined)
    }
  }
})
test('pin exports by repository and revision, extract literal user filters', () => {
  assert.equal(downloadName(issue, 'a'.repeat(40), 'patch'), 'user-repo-issue-3-aaaaaaaaaaaa.patch')
  assert.equal(downloadName(issue, 'b'.repeat(40), 'patch', 'a'.repeat(64)),
    'user-repo-issue-3-bbbbbbbbbbbb-aaaaaaaaaa.patch')
  assert.equal(sourceRequest('在 smhongok/file.bst #1 的 README.md 中查找', 'smhongok/file.bst').path,'README.md')
  assert.deepEqual(sourceRequest('请定位 src/test.py 关键词 "def run"'), {path:'src/test.py', keyword:'def run'})
  assert.equal(sourceRequest('按关键字 bibliographystyle 精确查找').keyword, 'bibliographystyle')
})
test('import binds SHA, bytes and assertions even on exit zero', async () => {
  const work = { ref: 'b'.repeat(40), check: { patch: 'patch' } } as Work
  const run = { passed: true, output: 'ok', exitCode: 0, assertions: [{name: 'file', passed: true}] }
  const failure = { ...run, passed: false, assertions: [{name: 'file', passed: false}] }
  const data = { version: 2, commit: work.ref, patchSha256: await patchHash('patch'), command: 'test',
    baseline: failure, result: run }
  const parsed = await parseRun(JSON.stringify(data), work)
  assert.equal(parsed.origin, 'local')
  assert.equal(parsed.outcome, 'pass')
  assert.match(parsed.before!, /✗ file/)
  assert.equal((await parseRun(JSON.stringify({...data, result: failure}), work)).outcome, 'fail')
  for (const invalid of [{commit:'x'}, {patchSha256:'wrong'}, {result:{...failure,passed:true}},
    {result:{...run,assertions:[]}}, {baseline:{...run,assertions:[{name:'other', passed:true}]}}])
    await assert.rejects(parseRun(JSON.stringify({...data,...invalid}), work))
})
test('skipped-only CLI runs stay unverified even when a legacy record reports success', async () => {
  const work = { ref: 'b'.repeat(40), check: { patch: 'patch', checks: [{ passed: true }] } } as Work
  const run = { passed: true, output: 'ok', exitCode: 0, assertions: [{ name: 'OK', passed: true }] }
  const digest = await patchHash('patch')
  for (const version of [1, 2]) {
    const data = { version, commit: work.ref, patchSha256: digest, command: 'test', baseline: run }
    for (const output of ['Ran 1 test in 0.000s\r\n\r\nOK (skipped=1)\r\n',
      'Ran 12 tests in 0.020s\n\nOK (skipped=12)', 'Ran 1 test\n\x1b[32mOK\x1b[0m (skipped=1)',
      'Ran 0 tests in 0.000s\nOK']) {
      for (const passed of [true, false]) {
        const imported = await parseRun(JSON.stringify({ ...data, result: { ...run, output, passed } }), work)
        assert.equal(imported.outcome, undefined)
        assert.ok(imported.after?.endsWith(output))
        assert.equal(imported.exits?.after, 0)
        for (const outcome of [undefined, 'pass'] as const) {
          const current = { ...work, ...imported, outcome, publicVerification: 'All tests passed' }
          assert.equal(progress(current, [0, 1, 2], issue)[3], false)
          const draft = generatePR(issue, current)
          assert.match(draft.body, /Reported result: Not verified/)
          assert.doesNotMatch(draft.body, /Reported result: Passed|skipped=|All tests passed/)
          const previous = generatePR(issue, { ...current, after: 'OK', outcome: 'pass' })
          const stale = { ...current, pr: { body: previous.body, bodyBasis: previous.basis } }
          assert.doesNotMatch(reviewDraft(stale, draft).body, /Reported result: Passed/)
        }
      }
    }
    for (const output of ['Ran 12 tests in 0.020s\n\nOK (skipped=1)',
      'Ran 1 test in 0.001s\nOK\nRan 1 test in 0.001s\nOK (skipped=1)']) {
      assert.equal((await parseRun(JSON.stringify({ ...data, result: { ...run, output } }), work)).outcome, 'pass')
    }
  }
})
test('use only public proof in the English draft, translated proof stays local', () => {
  const draft = bilingualDraft(issue, { summary:'Fix', before:'PRIVATE', after:'PRIVATE',
    publicVerification:'12 tests passed', fixesIssue:true, origin:'local', exits:{before:2,after:0} },
    {title:'Fix', titleZh:'修正', summary:'Fix', summaryZh:'修正', verificationZh:'12 个测试通过'})
  assert.match(draft.body, /12 tests passed/)
  assert.match(draft.body, /Fixes #3/)
  assert.doesNotMatch(draft.body, /PRIVATE|测试/)
  assert.match(draft.localReview.bodyZh, /12 个测试通过/)
})
