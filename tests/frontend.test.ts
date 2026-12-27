import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('the frontend release check rejects credential leaks without printing values', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'contriblens-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const secret = 'synthetic-secret-for-tests'
  const run = () =>
    spawnSync(process.execPath, ['scripts/check-frontend.mjs', dir], {
      encoding: 'utf8',
      env: { GITHUB_CLIENT_SECRET: secret },
    })
  const path = join(dir, 'index.js')
  writeFileSync(path, 'const token = readSession()')
  assert.equal(run().status, 0)
  for (const value of [secret, 'ghp_' + 'a'.repeat(36), 'clientSecret: "test-fixture-value"']) {
    writeFileSync(path, value)
    const result = run()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Unsafe frontend file/)
    assert.equal((result.stdout + result.stderr).includes(value), false)
  }
  writeFileSync(path, '')
  writeFileSync(join(dir, '.env.local'), '')
  assert.equal(run().status, 1)
})
