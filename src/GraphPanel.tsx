import { useEffect, useId, useRef, useState } from 'react'
import {
  ArrowRight, ArrowUpRight, Braces, Check, ChevronDown, ChevronLeft, ChevronRight,
  CircleAlert, Code2, Download, FileText, GitCommitHorizontal, LoaderCircle, Network, Search, Sparkles,
  Square, Undo2,
} from 'lucide-react'
import { Select } from './SelectMenu'
import type { GraphNode, GraphProps, GraphReport, GraphStep } from './graphTypes'
import './graph-panel.css'

function Trace({ steps }: { steps: GraphStep[] }) {
  return (
    <ol className="cg-steps" aria-label="调查步骤">
      {steps.map(({ label, detail, state }, i) => (
        <li key={i} data-state={state}>
          <span aria-hidden="true">
            {state === 'running' ? <LoaderCircle className="cg-spin" size={15} />
              : state === 'error' ? <CircleAlert size={15} /> : <Check size={14} />}
          </span>
          <div>
            <strong>{label}</strong>
            {detail && <p>{detail}</p>}
          </div>
        </li>
      ))}
    </ol>
  )
}

function Report({ report, view, busy, disabled }: Complete) {
  const { index, findings, tests, verification, analysis, analyst, limitations, related, guide } = report
  const cautions = Array.from(new Set([...limitations, ...index.warnings]))
  return (
    <aside className="cg-report" aria-label="调查报告" tabIndex={0}>
      <h3><FileText size={17} />调查报告</h3>
      {guide && (
        <section className={guide.caution ? 'cg-guide cg-warning' : 'cg-guide'}>
          {guide.caution && <p><CircleAlert size={15} /> {guide.caution}</p>}
          {guide.url.startsWith('https://github.com/') && (
            <a href={guide.url.split('#')[0] + '#L' + guide.line} data-tip={guide.path}
              target="_blank" rel="noreferrer">
              核对贡献指南 · 第 {guide.line} 行 <ArrowUpRight size={14} />
            </a>
          )}
          {guide.quote && <details><summary>查看指南原文</summary><p>{guide.quote}</p></details>}
        </section>
      )}
      {analysis && (
        <section>
          <h4>{analyst || '模型解读'}</h4>
          <p>{analysis}</p>
        </section>
      )}
      {!!findings.length && (
        <section><h4>调查发现</h4><ul>{findings.map((text, i) => <li key={i}>{text}</li>)}</ul></section>
      )}
      {!!verification.length && (
        <section><h4>验证建议</h4><ul>{verification.map((text, i) => <li key={i}>{text}</li>)}</ul></section>
      )}
      {!!related?.length && (
        <section className="cg-related">
          <h4>提到此 Issue 的 PR</h4>
          <p>请核实改动范围和关闭原因，避免重复工作。</p>
          {related.map((pr) => (
            <a key={pr.number} href={`https://github.com/${index.repo}/pull/${pr.number}`}
              target="_blank" rel="noreferrer">
              <span data-state={pr.state}>{{ open: '开放', merged: '已合并', closed: '已关闭' }[pr.state]}</span>
              <bdi>#{pr.number} {pr.title} <ArrowUpRight size={14} /></bdi>
            </a>
          ))}
        </section>
      )}
      {!!tests.length && (
        <details>
          <summary>候选测试文件 · {tests.length}</summary>
          <ul>{tests.map((path) => (
            <li key={path}>
              <button className="cg-test" disabled={busy || disabled}
                onClick={() => view({ path, id: path, name: path, kind: 'file', line: 1 })}>
                <code>{path}</code> <Code2 size={15} />
              </button>
            </li>
          ))}</ul>
        </details>
      )}
      {!!cautions.length && (
        <details className="cg-cautions">
          <summary>覆盖范围与限制 · {cautions.length}</summary>
          <ul>{cautions.map((text, i) => <li key={i}>{text}</li>)}</ul>
        </details>
      )}
    </aside>
  )
}

// A single hop around the selected definition. Paths are decorative. Labels
// and button names convey the same direction on small screens and to AT.
function Arrows({ count, incoming }: { count: number; incoming: boolean }) {
  return (
    <svg className="cg-arcs" viewBox="0 0 48 100" preserveAspectRatio="none" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => {
        const y = (i + .5) * 100 / count
        const a = incoming ? y : 50
        const b = incoming ? 50 : y
        return <path key={i} d={`M0,${a} C23,${a} 25,${b} 48,${b}`} vectorEffect="non-scaling-stroke" />
      })}
    </svg>
  )
}

const groupSize = 3
const locationOf = (node: GraphNode) => node.path.split('/').at(-1) + ':' + node.line
function Neighbors({ incoming, nodes, choose }: {
  incoming: boolean
  nodes: GraphNode[]
  choose: (node: GraphNode) => void
}) {
  const [page, go] = useState(0)
  const title = incoming ? '调用者' : '调用目标'
  const group = nodes.slice(page * groupSize, (page + 1) * groupSize)
  const total = Math.ceil(nodes.length / groupSize)
  return (
    <div className={incoming ? 'cg-upstream' : 'cg-downstream'} role="group" aria-label={title}>
      <div className="cg-direction">
        {title} · {nodes.length}
        {total > 1 && (
          <div className="cg-page">
            <button aria-label={'上一组' + title} disabled={!page} onClick={() => go(page - 1)}><ChevronLeft size={15} /></button>
            {page + 1}/{total}
            <button aria-label={'下一组' + title} disabled={page + 1 >= total} onClick={() => go(page + 1)}><ChevronRight size={15} /></button>
          </div>
        )}
      </div>
      <div className="cg-branch">
        {!group.length && <p className="cg-missing">本次未检出</p>}
        {group.map((node) => (
          <button className="cg-node" key={node.id} data-tip={node.name + ' · ' + node.path + ':' + node.line}
            aria-label={title + ' ' + node.name + ' ' + node.path + ':' + node.line} onClick={() => choose(node)}>
            <bdi>{node.name}</bdi>
            <small>{locationOf(node)}</small>
          </button>
        ))}
        {!!group.length && <Arrows count={group.length} incoming={incoming} />}
      </div>
    </div>
  )
}

type Complete = GraphProps & { report: GraphReport }
function Diagram({ report, view, start, busy, disabled, outdated }: Complete) {
  const { nodes, edges, focusId, examined } = report
  const [trail, setTrail] = useState<string[]>([])
  const node = nodes.find((n) => n.id === (trail.at(-1) ?? focusId)) ?? nodes[0]
  const location = useRef<HTMLDivElement>(null)
  if (!node) return (
    <div className="cg-no-nodes">
      <Search size={22} />
      <strong>没有找到可展示的符号</strong>
      <p>可用报错堆栈中的函数或文件名重新调查，或在下方浏览仓库。</p>
    </div>
  )
  function choose(next?: GraphNode) {
    if (next?.id === node.id) return
    setTrail((prev) => next ? [...prev.slice(-19), next.id] : prev.slice(0, -1))
    location.current?.focus({ preventScroll: true })
  }
  const from = new Set(edges.filter((e) => e.to === node.id).map((e) => e.from))
  const to = new Set(edges.filter((e) => e.from === node.id).map((e) => e.to))
  const neighbors = (ids: Set<string>) => nodes.filter((n) => n.id !== node.id && ids.has(n.id))
  const otherDefinitions = nodes.filter((n) => n.id !== node.id && examined.includes(n.id))
  const snippet = node.snippet || node.signature
  return (
    <div className="cg-diagram">
      <div className="cg-diagram-head">
        <h3>调用关系</h3>
        <button className="cg-return" aria-label="返回上个符号" data-tip="返回上个符号" disabled={!trail.length}
          onClick={() => choose()}><Undo2 size={15} /></button>
        <Select variant="inline" label="定位符号" value={node.id}
          options={nodes.map((n) => [n.id, n.name + ' · ' + locationOf(n)])}
          onChange={(id) => choose(nodes.find((n) => n.id === id))} />
      </div>
      <div className="cg-canvas">
        <Neighbors incoming key={'from-' + node.id} nodes={neighbors(from)} choose={choose} />
        <div className="cg-center">
          <div className="cg-direction">当前符号{to.has(node.id) && ' · 递归调用'}</div>
          <div ref={location} tabIndex={-1} className="cg-node cg-focus" aria-live="polite">
            <bdi>{node.name}</bdi>
            <small>{locationOf(node)}</small>
          </div>
        </div>
        <Neighbors incoming={false} key={'to-' + node.id} nodes={neighbors(to)} choose={choose} />
      </div>
      <div className="cg-evidence" key={node.id}>
        <div className="cg-file">
          <Braces size={16} /><bdi>{node.path}:{node.line}</bdi>
          <span>{examined.includes(node.id) ? '已追查' : '关联符号'}</span>
        </div>
        {snippet && <pre tabIndex={0} aria-label="符号源码片段"><code>{snippet}</code></pre>}
        <div className="cg-actions">
          <button className="text-btn" onClick={() => view(node)} disabled={busy || disabled}>
            <Code2 size={16} />查看源码
          </button>
          <button className="text-btn" disabled={busy || disabled || outdated} onClick={() => start(node.name, node)}>
            继续调查<ArrowRight size={15} />
          </button>
        </div>
      </div>
      {!from.size && !to.size && otherDefinitions.length > 0 && (
        <section className="cg-other" aria-label="其他已查定义">
          <h4>其他已查定义</h4>
          <p>当前符号未检出直接调用关系。若涉及别名或动态调用，请结合运行结果核实。</p>
          {otherDefinitions.map((n) => (
            <button key={n.id} onClick={() => choose(n)} data-tip={n.path + ':' + n.line}>
              <bdi>{n.name}</bdi>
              <small>{locationOf(n)}</small>
              <ChevronRight size={15} />
            </button>
          ))}
        </section>
      )}
    </div>
  )
}

function Result(props: Complete) {
  const { report, download, outdated } = props
  const { summary, index, steps, clue } = report
  return (
    <div className="cg-result">
      <div className="cg-summary">
        <div>
          {outdated && <p className="cg-warning">Issue 或源码版本已更新，以下是上次的调查结果。请重新调查。</p>}
          <p role="status">{summary}</p>
        </div>
        <button className="text-btn" onClick={download}><Download size={15} />导出报告</button>
      </div>
      <div className="cg-columns">
        <Diagram {...props} />
        <Report {...props} />
      </div>
      <details className="cg-trace">
        <summary>调查过程 · {steps.length} 步</summary>
        {clue && <p>调查线索 · {clue}</p>}
        {!!report.terms.length && <p>检索词 · {report.terms.join('、')}</p>}
        <p>{index.cached ? '复用索引' : '新建索引'} · {index.files.toLocaleString()} 个文件 · {index.nodes.toLocaleString()} 个符号 · {index.edges.toLocaleString()} 条关系</p>
        <Trace steps={steps} />
      </details>
    </div>
  )
}

export default function GraphPanel(props: GraphProps) {
  const { report, busy, disabled, steps, error, start, stop } = props
  const [clue, setClue] = useState(report?.clue ?? '')
  const [open, setOpen] = useState(true)
  const region = useId()
  const target = useRef<GraphNode | undefined>(undefined)
  const investigate = (term: string, node?: GraphNode) => {
    target.current = node
    const query = term.slice(0, 160)
    setClue(query)
    start(query, node)
  }
  const submit = () => {
    if (busy || disabled) return
    setOpen(true)
    investigate(clue.trim(), error ? target.current : undefined)
  }
  useEffect(() => {
    if (busy || report) setOpen(true)
  }, [busy, report?.createdAt])
  useEffect(() => {
    if (report) setClue(report.clue)
  }, [report?.createdAt])
  return (
    <section className="card cg-panel" aria-label="Pi 代码调查">
      <div className="cg-top">
        <div className="cg-title">
          <span><Network size={20} /></span>
          <div>
            <h2>代码调查</h2>
            {report ? (
              <p data-tip={report.index.ref}><GitCommitHorizontal size={14} />{report.index.ref.slice(0, 9)} · {report.nodes.length} 个符号</p>
            ) : <p>用 CodeGraph 追踪调用关系，定位相关测试</p>}
          </div>
        </div>
        <form onSubmit={(e) => { e.preventDefault(); submit() }}>
          <div className="input">
            <Search size={15} />
            <input maxLength={160} aria-label="调查线索" placeholder="函数名或错误信息（可选）" autoComplete="off"
              disabled={busy || disabled} value={clue} onChange={(e) => { target.current = undefined; setClue(e.target.value) }} />
          </div>
          {busy ? (
            <button key="stop" type="button" className="btn" onClick={stop}><Square size={13} />停止调查</button>
          ) : (
            <button key="run" className="btn primary" type="submit" disabled={disabled}>
              <Sparkles size={16} />{error ? '重试调查' : report ? '重新调查' : 'Pi 深度调查'}
            </button>
          )}
          {report && !busy && (
            <button type="button" className="cg-fold" aria-expanded={open} aria-controls={region}
              aria-label={open ? '收起报告' : '展开报告'} data-tip={open ? '收起报告' : '展开报告'}
              onClick={() => setOpen(!open)}><ChevronDown size={18} /></button>
          )}
        </form>
      </div>
      {busy && (
        <div className="cg-progress" role="status" aria-live="polite">
          {steps.length ? <Trace steps={steps} /> : <p><LoaderCircle className="cg-spin" size={15} /> 正在准备调查…</p>}
        </div>
      )}
      {!busy && error && <p className="cg-failed" role="alert"><CircleAlert size={16} />{error}</p>}
      <div id={region} hidden={!open || busy}>
        {report && <Result key={report.createdAt} {...props} start={investigate} report={report} />}
      </div>
    </section>
  )
}
