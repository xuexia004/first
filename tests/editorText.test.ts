import assert from 'node:assert/strict'
import test from 'node:test'
import { editorText, restoreLineEndings } from '../src/editorText.ts'

test('typing and reverting is byte-exact, including a missing final line break', () => {
  for (const original of [
    'Line 1\nLine 2\nLine 3\r\nold text\n',
    'Line 1\nLine 2\r\nold text',
    'Line 1\nold text\n',
    'Line 1\r\nold text\r\n',
  ]) {
    const shown = editorText(original)
    const typed = restoreLineEndings(original, original, 'x' + shown)
    assert.equal(typed, 'x' + original)
    assert.equal(restoreLineEndings(original, typed, shown), original)
    assert.equal(restoreLineEndings(original, original, shown.replace('old', 'new')), original.replace('old', 'new'))
  }
})

test('inserted and deleted lines keep the endings of the untouched suffix', () => {
  const original = 'one\nsecond\r\nthird\nfourth\r\nlast'
  const inserted = restoreLineEndings(original, original, 'one\nextra\nsecond\nthird\nfourth\nlast')
  assert.equal(inserted, 'one\nextra\r\nsecond\r\nthird\nfourth\r\nlast')
  const deleted = restoreLineEndings(original, inserted, 'one\nextra\nthird\nfourth\nlast')
  assert.equal(deleted, 'one\nextra\r\nthird\nfourth\r\nlast')
  assert.equal(restoreLineEndings(original, deleted, editorText(original)), original)
})

test('the caret distinguishes identical lines with different endings', () => {
  const original = 'same\r\nsame\nend'
  assert.equal(restoreLineEndings(original, original, 'same\nend', 0), 'same\nend')
  assert.equal(restoreLineEndings(original, original, 'same\nend', 5), 'same\r\nend')
  assert.equal(restoreLineEndings(original, original, 'same\nsame\nsame\nend', 5), 'same\r\n' + original)
})

test('a new line in a CRLF file retains its style, even after clearing the editor', () => {
  const original = 'first\r\nlast'
  assert.equal(restoreLineEndings(original, original, 'first\nlast\n'), original + '\r\n')
  assert.equal(restoreLineEndings(original, '', 'new\nlines'), 'new\r\nlines')
})
