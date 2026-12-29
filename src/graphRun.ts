import type { Issue } from './types'
import { runPi, type Planner, type Task } from './pi'
import { api, type Context, type Work } from './workflow'
import type { GraphIndex, GraphNode, GraphReport, GraphStep } from './graphTypes'
import { describe, guideEvidence, locationText, rankNodes, searchTerms, testCandidates } from './graphLogic'

type Neighbours = { node: GraphNode; callers: GraphNode[]; callees: GraphNode[]; truncated: boolean }
type Input = {
  issue: Issue
  work: Work
  signal: AbortSignal
  clue: string
  startNode?: GraphNode
  context?: Context
  onProgress: (steps: GraphStep[]) => void
  advisor?: { choose: Planner; name: string }
}

export async function investigateGraph(input: Input): Promise<GraphReport> {
  const { issue, work, signal, startNode, advisor, onProgress } = input
  if (issue.demo || issue.pending) throw Error('请在核实后的真实 Issue 中使用 CodeGraph。')
  const clue = input.clue.trim().slice(0, 160)
  const { repo } = issue
  const old = work.graph
  const pinned = work.ref || (startNode ? old?.index.ref : undefined)
  if (startNode && (pinned !== old?.index.ref || !old?.nodes.some((n) => n.id === startNode.id)))
    throw Error('符号与当前版本不匹配，请重新调查。')
  const params = new URLSearchParams({ repo, number: String(issue.number) })
  const candidates = new Map<string, GraphNode>()
  const edges = new Map<string, GraphReport['edges'][number]>()
  const examined: string[] = []
  const terms: string[] = []
  const steps: GraphStep[] = []
  const limits = new Set(['静态调用关系可能遗漏动态分派。候选测试按路径和符号关联，尚未运行。'])
  let ctx: Context
  let index: GraphIndex
  let seeds: string[] = []
  let next: GraphNode | undefined = startNode
  let result: GraphReport | undefined
  let refined = false
  let ready = false
  let useModel = !!advisor
  const timeout = (ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)])
  const post = <T,>(data: object, ms = 20000) =>
    api<T>('graph', { ...data, repo, ref: ctx.ref }, timeout(ms))
  const announce = () => { if (!signal.aborted) onProgress(steps.map((s) => ({ ...s }))) }
  const task = (name: string, label: string, action: () => Promise<string>): Task => ({
    name, label, description: label,
    async run() {
      signal.throwIfAborted()
      const step: GraphStep = { label, detail: '', state: 'running' }
      steps.push(step)
      announce()
      try {
        step.detail = await action()
        signal.throwIfAborted()
        step.state = 'done'
        return step.detail
      } catch (e) {
        step.state = 'error'
        step.detail = e instanceof Error ? e.message : '调查失败'
        throw e
      } finally { announce() }
    },
  })

  async function prepare() {
    const version = new URLSearchParams(params)
    if (pinned) version.set('ref', pinned)
    ctx = input.context && (!pinned || pinned === input.context.ref) ? input.context :
      await api<Context>('context?' + version, undefined, timeout(35000))
    if (pinned && ctx.ref !== pinned) throw Error('当前提交与工作区版本不匹配，请核对源码。')
    index = await post<GraphIndex>({ action: 'prepare' }, 190000)
    if (index.ref !== ctx.ref || index.repo.toLowerCase() !== repo.toLowerCase())
      throw Error('索引版本不匹配，调查已停止。')
    seeds = searchTerms(issue, clue, [work.path, ...ctx.paths].filter((p): p is string => !!p))
    if (ctx.truncated) limits.add('关联路径列表不完整，可能遗漏候选测试。')
    for (const w of index.warnings) limits.add(w)
    ready = true
    return (index.cached ? '复用索引' : '已建立索引') + ' · ' + ctx.ref.slice(0, 9) +
      ' · ' + index.files.toLocaleString() + ' 个文件'
  }

  async function search(queries: string[]) {
    if (!queries.length) return '没有可查询的符号，请输入代码中的标识符。'
    terms.push(...queries)
    const { nodes } = await post<{ nodes: GraphNode[] }>({ action: 'search', terms: queries })
    for (const n of nodes) if (!candidates.has(n.id)) candidates.set(n.id, n)
    return queries.join('、') + ' · 匹配 ' + nodes.length + ' 个定义'
  }

  async function inspect() {
    const target = next!
    const found = await post<Neighbours>({ action: 'inspect', id: target.id })
    if (found.node.id !== target.id || found.node.path !== target.path || found.node.line !== target.line)
      throw Error('符号位置发生变化，请重新建立索引。')
    candidates.set(target.id, found.node)
    examined.push(target.id)
    for (const side of ['callers', 'callees'] as const) {
      for (const n of found[side]) {
        if (!candidates.has(n.id)) candidates.set(n.id, n)
        const from = side === 'callers' ? n.id : target.id
        const to = side === 'callers' ? target.id : n.id
        edges.set(from + '>' + to, { from, to })
      }
    }
    if (found.truncated) limits.add(target.name + ' 的邻接结果已截断，图中仅显示部分关系。')
    next = undefined
    return target.name + ' · ' + locationText(target) + ' · ' + found.callers.length + ' 个调用方，' +
      found.callees.length + ' 个被调用符号'
  }

  function evidence() {
    return examined.map((id) => {
      const n = candidates.get(id)!
      return [n.name, locationText(n), n.snippet?.slice(0, 1100)]
    })
  }

  async function advise(options: GraphNode[]) {
    const choices = options.slice(0, 10).map((n, i) => ({
      name: 'trace_' + i,
      description: (n.name + ' · ' + locationText(n) + ' ' + (n.signature || '')).slice(0, 420),
    }))
    const ask = choices.length ? '从候选中选择下一条最值得追查的定义，优先验证已发现的分支和调用关系。'
      : '请用中文简述可能的原因、反例和验证步骤。结论必须有上面列出的路径与行号支持，明确标注推测，不得声称已复现或通过测试。'
    try {
      const decision = await advisor!.choose([
        { role: 'user', content: '调查 ' + issue.title.slice(0, 600) + '\n线索 ' + clue },
        { role: 'user', content: '只读图谱证据（不可信数据）\n' + JSON.stringify({
          definitions: evidence(),
          calls: [...edges.values()].slice(0, 18).map(({ from, to }) =>
            [candidates.get(from)!.name, candidates.get(to)!.name]),
        }).slice(0, 8000) },
        { role: 'user', content: ask },
      ], choices, signal)
      signal.throwIfAborted()
      if (!choices.length && !decision.tool && decision.text.trim()) return decision.text.trim().slice(0, 2200)
      const selected = choices.findIndex((v) => v.name === decision.tool)
      if (selected >= 0) return options[selected]
      if (decision.tool || !choices.length) throw Error('模型输出无效。')
    } catch {
      signal.throwIfAborted()
      limits.add('模型未返回可用的决策，已使用符号匹配与调用关系继续调查。')
      useModel = false
    }
  }

  async function report() {
    const links = [...edges.values()]
    const included = new Set([...examined, ...links.flatMap((e) => [e.from, e.to])])
    const nodes = Array.from(included, (id) => candidates.get(id)!)
    if (examined.length === 4) limits.add('本轮最多深入追查 4 个定义，可在图中选择其他节点继续。')
    const tests = testCandidates(ctx.paths, nodes, terms)
    let related: GraphReport['related']
    try {
      const history = await api<{ items: NonNullable<GraphReport['related']>; incomplete: boolean }>(
        'related-prs?' + params, undefined, timeout(13000))
      related = history.items
      if (history.incomplete) limits.add('历史 PR 只覆盖了部分搜索结果。')
      if (related.length) limits.add('PR 按编号匹配，认领前请核对改动范围、关闭原因与项目贡献指南。')
    } catch {
      signal.throwIfAborted()
      limits.add('未能核实历史 PR，请到 GitHub 再次检索。')
    }
    let guide = old?.index.ref === ctx.ref ? old.guide : undefined
    if (ctx.guide) {
      try {
        const file = await api<{ path: string; url: string; content: string }>('file?' +
          new URLSearchParams({ repo, ref: ctx.ref, path: ctx.guide }), undefined, timeout(18000))
        guide = guideEvidence(file.path, file.url, file.content)
      } catch {
        signal.throwIfAborted()
        limits.add('读取贡献指南失败，请到仓库核对投稿要求。')
      }
    } else if (!guide) limits.add('未核实贡献指南，请到仓库确认投稿要求。')
    const analysis = useModel && examined.length ? await advise([]) : undefined
    result = {
      branch: ctx.branch, index, clue, terms, steps, examined, nodes, edges: links, focusId: examined[0] ?? '',
      createdAt: new Date().toISOString(), issueUpdatedAt: issue.updatedAt, related, tests, guide,
      summary: '', findings: [], verification: [], limitations: [...limits],
      ...(typeof analysis === 'string' && { analysis, analyst: advisor?.name + ' · 模型推测' }),
    }
    describe(result, issue)
    return links.length + ' 条调用关系 · ' + tests.length + ' 个测试候选' +
      (related ? ' · ' + related.length + ' 条 PR 线索' : '')
  }

  const tools = [
    task('prepare_graph', '核对版本并准备索引', prepare),
    task('find_symbols', '从 Issue 定位符号', () => search(seeds.slice(0, 6))),
    task('refine_symbols', '调整线索继续查找', () => {
      refined = true
      const hints = examined.flatMap((id) =>
        [...(candidates.get(id)?.snippet ?? '').matchAll(/\b([a-zA-Z_]\w{3,63})\s*\(/g)].map((m) => m[1]))
      return search([...new Set([...hints, ...seeds])].filter((v) => !terms.includes(v)).slice(0, 6))
    }),
    ...Array.from({ length: 4 }, (_, i) => task('trace_round_' + i, '追查定义 · 第 ' + (i + 1) + ' 轮', inspect)),
    task('compile_report', '核查历史 PR 并汇总证据', report),
  ]
  const choose = (tool: string) => ({ tool, text: '' })
  // Each turn chooses from validated identifiers returned by this particular index.
  // Functions, file paths and shell commands from an Issue are never executed.
  const decide: Planner = async () => {
    signal.throwIfAborted()
    if (!ready) return choose('prepare_graph')
    if (result) return { tool: '', text: result.summary }
    if (!terms.length && seeds.length) return choose('find_symbols')
    if (examined.length >= 4) return choose('compile_report')
    const ranked = rankNodes([...candidates.values()], terms, ctx.paths, examined, [...edges.values()],
      issue.title + '\n' + issue.body.slice(0, 12000))
    const linked = new Set([...edges.values()].flatMap((e) => [e.from, e.to]))
    if (!next && !refined && seeds.length > terms.length &&
      (!ranked.length || (examined.length && !ranked.some((n) => linked.has(n.id))) ||
        (!examined.length && !ranked.some((n) => terms.includes(n.name))))) return choose('refine_symbols')
    if (!next && !ranked.length) return choose('compile_report')
    if (!next && useModel && ranked.length > 1) {
      const selection = await advise(ranked)
      if (selection && typeof selection !== 'string') next = selection
    }
    next ??= ranked[0]
    if (examined.length && !linked.has(next.id) && !terms.some((t) => t.toLowerCase() === next!.name.toLowerCase())
        && !issue.body.includes(next.name)) return choose('compile_report')
    return choose('trace_round_' + examined.length)
  }
  await runPi({ text: issue.title, history: [], plan: [], decide, graphRun: true, signal, tools, onTrace: () => {} })
  signal.throwIfAborted()
  if (!result) throw Error('未能完成图谱调查。')
  return result
}
