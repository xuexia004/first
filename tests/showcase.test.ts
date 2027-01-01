import assert from 'node:assert/strict'
import test from 'node:test'
import { demoRequest } from '../src/showcase.ts'
import type { Check, Example } from '../src/workflow.ts'

function fixture(number: number) {
  const file = demoRequest('lab', { action: 'example', number, title: 'Test file' }) as Example
  const check = (edited: string) =>
    demoRequest('lab', { action: 'check', example: number, path: file.path, original: file.original, edited }) as Check
  return { file, check }
}

test('static check for #218 fails initially and passes after the example is applied', () => {
  const { file, check } = fixture(218)
  const unchanged = check(file.original)
  assert.equal(unchanged.patch, '')
  assert.equal(unchanged.result?.passed, false)
  const report = check(file.suggested)
  assert.equal(report.baseline?.passed, false)
  assert.equal(report.result?.passed, true)
  assert.equal(report.added, 9)
  for (const missing of ['session read timeout limits', 'HTTP connection timeout', 'timeout=60']) {
    assert.equal(check(file.suggested.replace(missing, 'omitted')).result?.passed, false)
  }
  assert.equal(report.removed, 0)
  assert.ok(report.checks.every(item => item.passed))
  assert.equal(check(file.suggested.replace('timeout=60', 'timeout=30')).result?.passed, false)
  assert.match(check(file.suggested.trimEnd()).patch, /No newline at end of file/)
})

test('a second fixture validates headings, conflict markers and sensitive content locally', () => {
  const { file, check } = fixture(164)
  assert.equal(check(file.suggested).result?.passed, true)
  assert.equal(check(file.suggested.replace('Reproduction', 'Other')).result?.passed, false)
  assert.equal(check(file.suggested + '<<<<<<< draft\n').checks[1].passed, false)
  assert.equal(check(file.suggested + 'password="demo-value"\n').checks[2].passed, false)
})

test('Setext headings pass but unclosed and diff3 conflicts still fail', () => {
  const { file, check } = fixture(164)
  const text = file.suggested + '\nChanges\n=======\n'
  assert.ok(check(text).checks.every(item => item.passed))
  for (const conflict of ['<<<<<<< HEAD\n', '<<<<<<< HEAD\na\n||||||| base\nb\n=======\nc\n>>>>>>> other\n']) {
    assert.equal(check(text + conflict).checks[1].passed, false)
  }
})

test('the showcase rejects non-demo actions and custom paths', () => {
  assert.deepEqual(demoRequest('assistant'), { model: '' })
  assert.throws(() => demoRequest('agent', { model: 'sample' }))
  assert.throws(() => demoRequest('lab', { action: 'check', example: 218, path: 'src/code.py', edited: '', original: '' }))
})
