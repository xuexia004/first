import assert from 'node:assert/strict'
import test from 'node:test'
import { sourceIndex } from '../src/sourceIndex.ts'

test('unquoted commands and explicit user keywords locate the actual failing line', () => {
  const lines = ['# Example', ...Array(14).fill(''), '\\bibliographystyle{ieee_fullname_supp}']
  const report = 'Use \\bibliographystyle{ieeenat_fullname_supp} instead of ' + lines[15]
  assert.equal(sourceIndex(lines, 'Typo in README', report), 15)
  assert.equal(sourceIndex(lines, 'Example', report, 'bibliographystyle'), 15)
  assert.equal(sourceIndex(lines, 'Example', report, 'unknown'), -1)
})

test('prefer the quoted failing command over an unrelated heading or stale line number', () => {
  const lines = ['# Description', '## Build', 'cargo buld --release && cd target/release']
  const report = '> cargo buld --release\r\n\r\nShould be\n> cargo build --release\nline: 14'
  assert.equal(sourceIndex(lines, 'README.md typo', report), 2)
  assert.equal(sourceIndex(lines, 'README.md typo', 'In Build, fix `cargo buld`'), 2)
})

test('unmatched quotations fall back to the named heading, title words or explicit no match', () => {
  const lines = ['# Overview', '## Configuration', 'Enable logging']
  assert.equal(sourceIndex(lines, 'Logging', 'Configuration refers to `missing`'), 1)
  assert.equal(sourceIndex(lines, 'Logging', '> missing'), 2)
  assert.equal(sourceIndex(lines, 'Typo', 'line: 70'), -1)
})
