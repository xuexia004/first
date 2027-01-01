import type { Check, Example, Run } from './workflow'

// Static release only. Operates on tiny built-in Markdown files, never executes submitted code.
function example(number: number, title: string): Example {
  if (number === 218) {
    const original = '# Demo client\n\nUse `DemoClient()` to start a session.\n'
    return {
      path: 'docs/client.md',
      original,
      suggested: original + '\nThe default timeout is 30 seconds. This session read timeout limits the wait for a response.\nThe HTTP connection timeout applies only when establishing a connection.\n\nTo override the session read timeout for a slow operation:\n\n```python\nclient = DemoClient(timeout=60)\n```\n',
      command: '示例文档检查 · 会话读取与 HTTP 连接超时、默认值及覆盖示例',
    }
  }
  const original = `# Case ${number}: ${title}\n\nDocumentation exercise only.\n`
  return {
    path: `docs/cases/issue-${number}.md`,
    original,
    suggested: original + `\n## Reproduction\nFollow the steps in issue #${number} on a clean checkout.\n\n## Expected result\nVerify the requested behavior: ${title}.\n`,
    command: '示例文档检查 · 复现步骤与预期结果两个小节（不验证功能）',
  }
}

function verify(number: number, text: string): Run {
  const failures = []
  if (number === 218) {
    if (!/\bdefault timeout is 30 seconds\b/i.test(text))
      failures.push('缺少示例约定的默认值说明（default timeout is 30 seconds）')
    const override = /^client = DemoClient\(timeout=([1-9]\d*)\)\s*$/m.exec(text)
    if (!/\bsession read timeout\b[^.\n]*(?:response|read data)/i.test(text))
      failures.push('请说明会话读取超时限制等待响应的时间')
    if (!/\bHTTP connection timeout\b[^.\n]*(?:connect|establish)/i.test(text))
      failures.push('请说明 HTTP 连接超时限制建立连接的时间')
    if (!override || override[1] !== '60')
      failures.push('请按演练目标给出 client = DemoClient(timeout=60) 示例')
  } else {
    for (const heading of ['Reproduction', 'Expected result'])
      if (!new RegExp('^## ' + heading + '\\r?\\n\\s*[^#\\s]', 'm').test(text))
        failures.push('缺少 ' + heading + ' 小节或正文')
  }
  const success = number === 218 ? '已找到默认 30 秒的说明和覆盖示例，以及会话读取与 HTTP 连接超时的说明。' : '复现步骤和预期结果两个小节均有正文。'
  return { passed: !failures.length, output: '仅检查内置示例文档。\n' + (failures.join('\n') || success) }
}

// A single unified diff hunk is sufficient for the three-line original fixtures.
function check(number: number, path: string, original: string, edited: string): Check {
  if (edited.includes('\0') || new TextEncoder().encode(edited).length > 256000)
    throw Error('仅支持不超过 256 KB 的 UTF-8 纯文本。')
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const before = lines(original), after = lines(edited)
  if (after.length > 6000) throw Error('单个文件最多支持 6000 行。')
  let start = 0, end = 0
  while (start < before.length && before[start] === after[start]) start++
  while (end < Math.min(before.length, after.length) - start && before.at(-end-1) === after.at(-end-1)) end++
  const changes = after.slice(start, after.length-end)
  const added = changes.length, removed = before.length - start - end
  const print = (list: string[], sign: string) => list.map((s) =>
    sign + s + (s.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')).join('')
  const patch = added || removed
    ? `--- a/${path}\n+++ b/${path}\n@@ -1,${before.length} +${after.length ? '1,' + after.length : '0,0'} @@\n` +
      print(before.slice(0, start), ' ') + print(before.slice(start, before.length-end), '-') +
      print(changes, '+') + print(before.slice(before.length-end), ' ')
    : ''
  // As in lab.py, a lone ======= can underline a Markdown heading.
  const conflict = /^(?:<{7}|>{7})(?:\s|$)/m.test(edited)
  const secret = /-----BEGIN [ A-Z]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}|\b(?:api[_-]?key|token|password|secret)["']?\s*[:=]\s*["'][^\r\n"']{8,}["']/i.test(changes.join(''))
  return {
    patch, added, removed,
    checks: [
      { name: '文件变更', passed: !!patch, detail: patch ? `新增 ${added} 行，删除 ${removed} 行。` : '前后内容相同。' },
      { name: '冲突标记', passed: !conflict, detail: conflict ? '检测到合并冲突标记。' : '未发现常见合并冲突标记。' },
      { name: '敏感信息', passed: !secret, detail: secret ? '新增行疑似含凭证，请移除并核实。' : '新增行未匹配常见凭证格式。' },
    ],
    baseline: verify(number, original), result: verify(number, edited),
  }
}

export function demoRequest(path: string, body?: object) {
  if (path === 'assistant' && !body) return { model: '' }
  const data = body as Record<string, unknown> | undefined
  if (path === 'lab' && data) {
    if (data.action === 'example' && typeof data.number === 'number' && typeof data.title === 'string')
      return example(data.number, data.title)
    if (data.action === 'check' && typeof data.example === 'number' &&
        data.path === example(data.example, '').path && typeof data.original === 'string' &&
        typeof data.edited === 'string')
      return check(data.example, String(data.path), data.original, data.edited)
  }
  throw Error('演示版仅支持内置任务。')
}
