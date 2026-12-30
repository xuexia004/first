import assert from 'node:assert/strict'
import test from 'node:test'
import { parseRun, patchHash, downloadName } from '../src/verification.ts'
import { sourceRequest } from '../src/sourceRequest.ts'
import { bilingualDraft } from '../src/prDraft.ts'
import type { Work } from '../src/workflow.ts'
import type { Issue } from '../src/types.ts'

const issue = { repo: 'user/repo', number: 3, title: 'cli' } as Issue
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
test('use only public proof in the English draft, translated proof stays local', () => {
  const draft = bilingualDraft(issue, { summary:'Fix', before:'PRIVATE', after:'PRIVATE',
    publicVerification:'12 tests passed', fixesIssue:true, origin:'local', exits:{before:2,after:0} },
    {title:'Fix', titleZh:'修正', summary:'Fix', summaryZh:'修正', verificationZh:'12 个测试通过'})
  assert.match(draft.body, /12 tests passed/)
  assert.match(draft.body, /Fixes #3/)
  assert.doesNotMatch(draft.body, /PRIVATE|测试/)
  assert.match(draft.localReview.bodyZh, /12 个测试通过/)
})
