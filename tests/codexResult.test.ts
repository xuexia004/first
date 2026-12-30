import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseCodexResult, codexPatchStats, type CodexTask } from '../src/codexResult.ts'
import { patchHash } from '../src/verification.ts'

const binding = { id: 'a'.repeat(32), repo: 'owner/lib', issue: 4, baseSha: 'b'.repeat(40) }
const task: CodexTask = {
  schema: 'contriblens.codex.task.v1', ...binding, baseBranch: 'main', title: 'Edge case', prompt: 'Fix',
}
const change = (path: string) => [
  'diff --git a/' + path + ' b/' + path, 'index abc1234..def5678 100644',
  '--- a/' + path, '+++ b/' + path, '@@ -1 +1 @@', '-old', '+new', '',
].join('\n')
const original = change('one')
async function result(patch = original, paths = ['one'], overrides = {}) {
  return JSON.stringify({
    schema: 'contriblens.codex.result.v1', ...binding, patch, patchSha256: await patchHash(patch),
    paths, mode: 'codex', summary: '修正', verification: 'One test failed.',
    tests: [{ command: 'pytest -q', status: 'failed', detail: 'failure', private: true }],
    risks: ['尚未验证其他平台'], ignored: true, ...overrides,
  })
}

test('accept actual Git output with additions, deletions, spaces, UTF-8, CRLF and incomplete lines', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'contriblens-codex-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'core.quotePath=false', '-c', 'core.autocrlf=false', ...args,
  ], { cwd, encoding: 'utf8', env: { ...env, LC_ALL: 'C', GIT_CONFIG_GLOBAL: join(cwd, 'no-config'), GIT_CONFIG_NOSYSTEM: '1' } })
  const save = (path: string, text: string) => writeFileSync(join(cwd, path), text)
  git('init', '--quiet', '--template=')
  save('留 空', '-- removed\r\nold')
  save('gone', 'a\n')
  const gap = 'a\n'.repeat(20)
  save('many', 'old\n' + gap + 'last\n')
  git('add', '.')
  const tree = git('write-tree').trim()
  save('留 空', '++ added\r\nnew')
  save('many', 'first\nnew\n' + gap + 'end\n')
  unlinkSync(join(cwd, 'gone'))
  save('added', '中文')
  git('add', '-A')
  const patch = git('diff', '--cached', '--no-renames', '--binary', '--no-ext-diff', '--no-textconv',
    '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--unified=3', tree)
  const parsed = await parseCodexResult(await result(patch, ['留 空', 'gone', 'added', 'many']), task)
  assert.deepEqual(codexPatchStats(parsed.patch), { added: 6, removed: 5 })
  assert.equal(parsed.patch, patch)
  assert.equal(parsed.tests[0].status, 'failed')
  assert.ok(!('ignored' in parsed) && !('private' in parsed.tests[0]))
})

test('import binds the whole task and patch bytes and preserves manual, unverified results', async () => {
  const manual = { mode: 'manual', verification: '', tests: [] }
  assert.deepEqual((await parseCodexResult(await result(original, ['one'], manual), task)).tests, [])
  for (const invalid of [
    { schema: 'x' }, { mode: 'admin' }, { id: 'b'.repeat(32) }, { issue: '4' }, { repo: 'fork/lib' },
    { baseSha: 'c'.repeat(40) }, { patchSha256: 'f'.repeat(64) }, { patch: original.replace('new', 'changed') },
    { paths: [] }, { paths: ['two'] }, { paths: ['one', 'one'] }, { paths: ['one', 'two'] },
  ]) await assert.rejects(parseCodexResult(await result(original, ['one'], invalid), task))
  await assert.rejects(parseCodexResult(await result(original + change('One'), ['one', 'One']), task))
  await assert.rejects(parseCodexResult(await result(original + change('two'), ['one']), task))
})

test('reject private and ambiguous paths even when the declared path and digest are consistent', async () => {
  for (const path of [
    '../file', '/etc/hosts', 'src//file', 'src/./x', 'C:/data', 'lib\\x', '.git/config',
    '.git /config', 'GIT~1/config', 'file:secret', '.env.local', 'keys/.SSH/file', 'id_rsa', 'k.PEM',
    'con.txt', 'file.', 'folder/Bi\u202edi', 'a\nb', 'path/to/.codex/config.toml', '.npmrc',
  ]) await assert.rejects(parseCodexResult(await result(change(path), [path]), task), undefined, path)
})

test('reject malformed or unsupported Git changes despite a matching digest', async () => {
  for (const patch of [
    original.replace('100644', '120000'), original.replace('100644', '160000'),
    original.replace('index', 'old mode 100644\nnew mode 100755\nindex'),
    original.replace('@@ -1 +1', '@@ -1 +2'), original + '@@ -1 +1 @@\n-a\n+b\n',
    original.replace('--- a/one', '--- a/two'), original.replace('+++ b/one', '+++ b/two'),
    original.replace('diff --git a/one', 'diff --git a/.git/config'),
    original.replace('@@ -1', '@@ -1,2'), original.replace('+new', '+a\0b'),
    original.slice(0, original.indexOf('@@')), original + 'GIT binary patch\n',
    original.replace('index', 'rename to other\nindex'), original + '--- a/evil\n+++ b/evil\n',
    original.replace('new', 'ghp_' + 'a'.repeat(32)),
  ]) await assert.rejects(parseCodexResult(await result(patch), task))
})

test('public verification accepts web links but rejects drive paths and credentials', async () => {
  for (const scheme of ['http', 'https']) {
    const verification = scheme + '://github.com/org/app/actions/runs/123'
    assert.equal((await parseCodexResult(await result(original, ['one'], { verification }), task)).verification, verification)
  }
  for (const verification of ['See C:/project/app.py', '(d:\\file)', 'https://user:password@example.org/', 'Bearer secret'])
    await assert.rejects(parseCodexResult(await result(original, ['one'], { verification }), task))
})

test('limit UTF-8 sizes, report shape and public verification', async () => {
  await assert.rejects(parseCodexResult('中'.repeat(1024 * 1024 + 1), task), /3 MiB/)
  await assert.rejects(parseCodexResult(await result(original.replace('new', '中'.repeat(700000))), task), /2 MiB/)
  for (const invalid of [
    { summary: '' }, { summary: 'x'.repeat(2001) }, { verification: 'C:\\Users\\a\\file' }, { verification: '中文' },
    { tests: [{}] }, { tests: [null] }, { tests: [{ command: 'a', status: 'ok', detail: 'b' }] },
    { tests: [{ command: '', status: 'passed', detail: '' }] }, { risks: [2] }, { risks: Array(21).fill('a') },
    { paths: Array(101).fill('one') },
  ]) await assert.rejects(parseCodexResult(await result(original, ['one'], invalid), task))
})
