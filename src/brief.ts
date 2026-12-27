import type { Issue } from './types'

// Keep quotes from the author. A title alone cannot establish acceptance criteria.
export function problemBrief(issue: Issue, original: string) {
  if (issue.demo && issue.number === 218 && issue.repo === 'modelcontextprotocol/python-sdk') {
    return {
      problem: '客户端文档没有写明会话读取超时的默认值，用户也不知道如何覆盖它。',
      expected:
        '在 docs/client.md 写明默认 30 秒，并给出将会话超时改为 60 秒的示例。只改文档，保持客户端行为不变。',
      criteria: ['说明会话读取超时与 HTTP 连接超时的区别。', '示例与默认值放在一起，能通过内置文档检查。'],
      reproduction: '',
      checklist: false,
    }
  }
  const text = original
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/\r/g, '')
    .trim()
  const blocks: { name: string; lines: string[] }[] = [{ name: '', lines: [] }]

  let inCode = false
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      inCode = !inCode
      continue
    }
    if (inCode) continue
    const heading =
      line.match(/^\s*(?:#{1,6}\s+|\*\*)([^*\n]{1,90}?)(?:\*\*|$)\s*(.*)$/) ||
      line.match(
        /^\s*((?:actual|current|expected)(?: (?:behaviou?r|result|outcome))?|problem|description|复现步骤|预期行为|实际行为|验收标准)[:：]\s*(.*)$/i,
      )
    if (heading) blocks.push({ name: heading[1], lines: [heading[2]] })
    else blocks[blocks.length - 1].lines.push(line)
  }
  function plain(line: string) {
    return line
      .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/^[\s>*#-]*(?:\[[ xX]\]\s*)?/, '')
      .replace(/\*\*|`/g, '')
      .trim()
  }
  function usable(line: string) {
    return !!line && !/^(?:_?no response_?|n\/?a|none|\.+|\s*[-_]*|~~~)$/i.test(line)
  }
  function clip(s: string, max = 310) {
    return s.length > max ? s.slice(0, max) + '…' : s
  }
  const excluded = /\b(?:non[- ]?goals?|out of scope|not (?:required|planned))\b|非目标|不在范围|不包含/i
  function section(pattern: RegExp) {
    for (const block of blocks.filter((b) => !excluded.test(b.name) && pattern.test(b.name))) {
      const lines = block.lines.map(plain).filter(usable)
      if (lines.length) return clip(lines.join(' '))
    }
    return ''
  }
  const included = blocks.filter((b) => !excluded.test(b.name))
  const checks = included
    .filter((b) => !/before (filing|submitting)|checklist|prerequisites|确认事项/i.test(b.name))
    .flatMap((b) => b.lines)
    .filter((l) => /^\s*[-*]\s+\[ \]/.test(l))
  const acceptance = included.filter((b) => /acceptance|definition of done|验收|完成条件/i.test(b.name))
  const criteria = [
    ...new Set((acceptance.length ? acceptance.flatMap((b) => b.lines) : checks).map(plain).filter(usable)),
  ]
    .slice(0, 5)
    .map((l) => clip(l, 180))
  const problem =
    issue.summary ||
    section(/actual|current|unexpected|problem|bug description|what happened|现象|问题描述|实际/i) ||
    section(/context|背景/i) ||
    section(/^$|description|summary|overview|描述|概述/i) ||
    issue.title
  const expected =
    section(
      /\b(?:expected|desired|goals?|proposed (?:solution|changes?)|what should happen|requirements|scope of work|what to (?:do|change)|what needs to be done)\b|预期|期望|目标|建议方案|需求说明/i,
    ) || (issue.demo ? issue.suggestion || '' : '')
  const reproduction = section(/steps to reproduce|reproduction|how to reproduce|复现步骤/i)
  return { problem, expected, criteria, reproduction, checklist: !acceptance.length }
}
