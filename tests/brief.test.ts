import test from 'node:test'
import assert from 'node:assert/strict'
import { problemBrief } from '../src/brief.ts'
import type { Issue } from '../src/types.ts'

const task = { repo: 'example/sdk', number: 218, title: 'Document timeouts' } as Issue

test('extracts observations, reproducible steps and explicit acceptance in source order', () => {
  const brief = problemBrief(
    task,
    [
      '### Background',
      'Build 21',
      '### Actual behavior',
      'Sometimes requests hang.',
      '### Steps to reproduce',
      '1. Request a missing file.',
      '### Expected behavior',
      'Return HTTP 404.',
      '### Acceptance criteria',
      '- [ ] Add a test.',
      '- [ ] Update the docs.',
      '## Notes',
      'One more thing.',
    ].join('\n'),
  )
  assert.equal(brief.problem, 'Sometimes requests hang.')
  assert.equal(brief.reproduction, '1. Request a missing file.')
  assert.equal(brief.expected, 'Return HTTP 404.')
  assert.deepEqual(brief.criteria, ['Add a test.', 'Update the docs.'])
  assert.equal(brief.checklist, false)
})

test('does not invent targets from a similar demo number, comments, code or submission templates', () => {
  const brief = problemBrief(
    task,
    [
      '<!-- ## Expected behavior\nShould not appear -->',
      '~~~sh',
      '## Goal',
      '- [ ] Hidden',
      '~~~',
      '## Prerequisites',
      '- [ ] I have searched similar issues',
      '### Expected result',
      '_No response_',
    ].join('\n'),
  )
  assert.equal(brief.problem, task.title)
  assert.equal(brief.expected, '')
  assert.deepEqual(brief.criteria, [])
})

test('distinguishes open tasks from acceptance criteria and handles inline Chinese headings', () => {
  const brief = problemBrief(
    task,
    '实际行为：空页面\n预期行为：显示错误\n## 任务\n- [ ] 补充测试\n- [x] 已定位',
  )
  assert.equal(brief.problem, '空页面')
  assert.equal(brief.expected, '显示错误')
  assert.deepEqual(brief.criteria, ['补充测试'])
  assert.equal(brief.checklist, true)
})

test('non-goals and unexpected results must not become requested behavior', () => {
  const brief = problemBrief(
    task,
    '## Unexpected behavior\nNo response from host.\n## Non-goals\n- [ ] Rewrite the SDK.',
  )
  assert.equal(brief.problem, 'No response from host.')
  assert.equal(brief.expected, '')
  assert.deepEqual(brief.criteria, [])
})
