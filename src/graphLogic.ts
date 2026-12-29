import type { GraphNode, GraphReport } from './graphTypes'
import type { Issue } from './types'

const words = (text: string) => text.match(/[A-Za-z_$][A-Za-z0-9_$]{1,69}/g) ?? []
const common = new Set(('the and for are from this that can could would should when where how with without bug ' +
  'test tests py ts js none true false new type self import class func def error fix issue model case file ' +
  'before after does using used help fail fails failed get set use app project please python example version ' +
  'have code expected actual description reproduction implementation module initial checks behavior not support ' +
  'src lib index main readme contributing').split(' '))
const testFile = (path: string) => /(^|\/)(__tests__|tests?|specs?)(\/|_)|[._](spec|test)\./i.test(path)
const basename = (path: string) => path.split('/').pop()!.split('.')[0]
const unique = <T,>(a: T[]) => [...new Set(a)]

export function searchTerms(issue: Issue, clue: string, paths: string[]) {
  const mentioned = issue.title + '\n' + issue.body.slice(0, 12000)
  const score = new Map<string, number>()
  function add(text: string, weight: number) {
    for (const w of words(text)) {
      if (w.length > 64 || (weight < 100 && (w.length < 3 || common.has(w.toLowerCase())))) continue
      const value = weight + (w.includes('_') ? 12 : 0) + (/[a-z][A-Z]/.test(w) ? 5 : 0)
        + Math.min(w.length, 40) / 4
      score.set(w, Math.max(value, score.get(w) ?? 0) + (score.has(w) ? 0.2 : 0))
    }
  }
  add(clue, 110)
  for (const m of mentioned.matchAll(/`([^`\n]{2,150})`/g)) add(m[1], 55)
  for (const m of mentioned.matchAll(/\b([A-Za-z_]\w{2,63})\s*\(/g)) add(m[1], 50)
  add(issue.title, 44)
  for (const p of paths.slice(0, 10)) add(basename(p), 28)
  add(mentioned.slice(0, 2800), 8)
  return [...score].sort((a, b) => b[1] - a[1]).map(([word]) => word).slice(0, 28)
}

export function rankNodes(nodes: GraphNode[], terms: string[], paths: string[], inspected: string[],
  edges: GraphReport['edges'], issueText: string) {
  const known = new Set(inspected)
  const front = new Set<string>()
  for (const { from, to } of edges) {
    if (known.has(from)) front.add(to)
    if (known.has(to)) front.add(from)
  }
  const termsLower = terms.map((word) => word.toLowerCase())
  const weight = (node: GraphNode) => {
    const name = node.name.toLowerCase()
    const pos = termsLower.indexOf(name)
    const file = paths.indexOf(node.path)
    return (pos < 0 ? 0 : Math.max(5, 65 - pos * 5)) +
      (front.has(node.id) ? 68 : 0) + (issueText.includes(node.path) ? 38 : 0) +
      (file >= 0 && file < 10 ? 20 - file : 0) + (issueText.includes(node.name) ? 16 : 0) +
      (/method|function|constructor/.test(node.kind) ? 14 : 0) +
      (testFile(node.path) ? (inspected.length >= 2 ? 18 : -24) : 0)
  }
  return nodes.filter((n) => !known.has(n.id)).map((n) => ({ n, weight: weight(n) }))
    .sort((a, b) => b.weight - a.weight).map(({ n }) => n)
}

export function testCandidates(paths: string[], nodes: GraphNode[], terms: string[]) {
  const stems = unique(nodes.map((n) => basename(n.path).replace(/^_+/, '').toLowerCase()))
    .filter((v) => v.length > 3 && !common.has(v))
  const direct = new Set(nodes.filter((n) => testFile(n.path)).map((n) => n.path))
  const needles = terms.slice(0, 10).map((t) => t.toLowerCase().replace(/^_/, '')).filter((t) => t.length > 3)
  return unique([...direct, ...paths.filter(testFile)]).map((path) => {
    const name = basename(path).toLowerCase()
    return { path, count: (direct.has(path) ? 10 : 0) +
      stems.filter((s) => name.includes(s)).length * 3 + needles.filter((s) => name.includes(s)).length }
  }).filter(({ count }) => count > 0).sort((a, b) => b.count - a.count).slice(0, 5).map((v) => v.path)
}

export const locationText = (node: GraphNode) => node.path + ':' + node.line
export function describe(report: GraphReport, issue: Issue) {
  const { nodes, edges, examined } = report
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const focus = byId.get(report.focusId)
  const incoming = edges.filter((e) => e.to === focus?.id)
  const outgoing = edges.filter((e) => e.from === focus?.id)
  const places = (ids: string[]) => unique(ids.map((id) => byId.get(id)!.name)).slice(0, 3).join('、')
  if (!focus) {
    report.summary = '当前索引没有匹配的定义。请补充报错栈中的函数名，或在仓库文件中核对路径。'
    report.verification = ['从最小复现中提取异常所在的路径和函数名，再次调查。']
    return
  }
  const explicit = (issue.title + '\n' + issue.body).includes(focus.name)
  report.summary = '优先核查 ' + focus.name + '（' + locationText(focus) + '）。' +
    (explicit ? 'Issue 原文提到了这个符号。' : '它与检索线索或所选符号匹配。') +
    '本轮追查了 ' + examined.length + ' 个定义，记录 ' + edges.length + ' 条静态调用关系。'
  if (incoming.length) report.findings.push(places(incoming.map((e) => e.from)) +
    ' 调用 ' + focus.name + '，复现时可从调用方核对传入值。')
  if (outgoing.length) report.findings.push(focus.name + ' 调用 ' +
    places(outgoing.map((e) => e.to)) + '，可在这些调用前后对比返回值和异常。')
  for (const id of examined) {
    const node = byId.get(id)!
    const near = edges.filter((e) => e.from === id && e.to !== id && examined.includes(e.to))
    if (near.length) report.findings.push(locationText(node) + ' · ' + node.name + ' → ' + places(near.map((e) => e.to)))
    if (edges.some((e) => e.from === id && e.to === id))
      report.findings.push(locationText(node) + ' · ' + node.name + ' 存在自调用，需核对终止条件与嵌套输入。')
  }
  if (!incoming.length && !outgoing.length && edges.length)
    report.limitations.push(focus.name + ' 没有直接调用记录。其他定义的连线不能证明它们与此符号有调用关系。')
  if (!edges.length) report.limitations.push('索引未返回调用边。可能涉及动态分派、间接引用或未索引代码。')
  if (!report.findings.length) report.findings.push(locationText(focus) + ' · ' + (focus.signature || focus.name))
  const hints = unique([...issue.body.matchAll(/`([A-Za-z_][\w-]{2,48})`/g)].map((m) => m[1]))
    .filter((v) => v !== focus.name).slice(0, 4)
  report.verification = [
    '在 ' + report.index.ref.slice(0, 9) + ' 上按 Issue 构造失败用例，记录 ' + focus.name + ' 的实际输入与期望结果。',
    ...(hints.length ? ['对比原文提及的 ' + hints.join('、') + '，逐一核实适用条件。'] : []),
    (report.tests.length ? '从 ' + report.tests[0] + ' 检查现有覆盖，' : '定位同模块的测试入口，') +
      '加入回归断言，在修改前后运行相同用例，并检查已有行为。',
  ]
}

const esc = (s: string) => s.replace(/\s+/g, ' ').replace(/[\\`*_{}[\]()<>#!|]/g, '\\$&')
export function graphMarkdown(issue: Issue, r: GraphReport) {
  const base = 'https://github.com/' + issue.repo + '/blob/' + r.index.ref + '/'
  const href = (path: string) => base + path.split('/').map((p) => encodeURIComponent(p)
    .replaceAll('(', '%28').replaceAll(')', '%29')).join('/')
  const cite = (id: string) => {
    const n = r.nodes.find((item) => item.id === id)!
    return '[' + esc(n.name + ' · ' + locationText(n)) + '](' + href(n.path) + '#L' + n.line + ')'
  }
  const list = (title: string, items: string[]) =>
    items.length ? '## ' + title + '\n\n' + items.map((t) => '- ' + t).join('\n') : ''
  return [
    '# ' + esc(issue.title), '[' + esc(issue.repo) + ' #' + issue.number + '](' + issue.url + ')',
    'CodeGraph · ' + r.index.ref + ' · ' + r.createdAt,
    '## 调查摘要\n\n' + esc(r.summary),
    r.analysis && '## ' + esc(r.analyst || '模型') + ' 解读（待验证）\n\n' + esc(r.analysis),
    r.guide && '[核对贡献指南 · L' + r.guide.line + '](' + href(r.guide.path) + '#L' + r.guide.line + ')',
    r.guide?.caution && '**' + esc(r.guide.caution) + '**\n\n> ' + esc(r.guide.quote),
    list('提到此 Issue 的 PR', (r.related ?? []).map((pr) =>
      '[#' + pr.number + ' ' + esc(pr.title) + '](' + pr.url + ') · ' + pr.state)),
    list('调查过程', r.steps.map((step) => esc(step.label + ' · ' + step.detail))),
    list('已查定义', r.examined.map(cite)), list('静态调用关系', r.edges.map(({ from, to }) => cite(from) + ' → ' + cite(to))),
    list('证据与调查建议', r.findings.map(esc)),
    list('候选测试文件', r.tests.map((path) => '[' + esc(path) + '](' + href(path) + ')')),
    list('验证计划', r.verification.map(esc)), list('限制', r.limitations.map(esc)),
  ].filter(Boolean).join('\n\n') + '\n'
}

// Only flag explicit restrictive language. No positive assertion of eligibility.
export function guideEvidence(path: string, url: string, content: string): NonNullable<GraphReport['guide']> {
  const lines = content.split('\n')
  const normalized = lines.map((s) => s.replace(/[*_`]/g, '').trim())
  const warnings = [
    { pattern: /(?:not|no longer|don't|doesn’t|doesn't) (?:currently )?accept(?:ing)? (?:external |outside |new |code )?(?:contributions|pull requests|prs)\b|不(?:再)?接受(?:外部)?(?:贡献|提交)/i,
      text: '指南限制外部投稿，请核对适用范围。若涉及现有 Issue，请先暂停投稿和留言。' },
    { pattern: /(?:without being assigned|must be assigned|requires? (?:an )?assignment|需先.{0,6}指派)/i,
      text: '指南提到指派条件，请先核对认领要求。' },
    { pattern: /(?:generated|refined|assisted) by AI.{0,60}(?:disclos|declar)|(?:disclose|declare).{0,50}\bAI\b|AI.{0,18}(?:需披露|须声明)/i,
      text: '指南要求披露 AI 参与，请人工复核并按规定说明。' },
  ]
  for (const { pattern, text } of warnings) {
    const hit = normalized.findIndex((s, i) => s && pattern.test(s + ' ' + (normalized[i + 1] || '')))
    if (hit < 0) continue
    const n = !pattern.test(normalized[hit]) && pattern.test(normalized[hit + 1] || '') ? hit + 1 : hit
    return { path, url, line: n + 1, quote: lines.slice(n, n + 4).join('\n').slice(0, 500), caution: text }
  }
  return { path, url, line: 1, quote: '', caution: '' }
}
