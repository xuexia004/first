import { useEffect, useRef, useState } from 'react'
import type { Issue } from './types'
import type { GraphNode, GraphReport, GraphStep } from './graphTypes'
import { graphMarkdown } from './graphLogic'
import { saveFile, type Context, type Work } from './workflow'
import GraphPanel from './GraphPanel'

type Props = {
  issue: Issue
  work: Work
  context?: Context
  disabled: boolean
  stale?: boolean
  save: (graph: GraphReport) => void
  view: (node: GraphNode, graph: GraphReport) => void
}
export default function GraphInvestigation({ issue, work, context, disabled, stale, save, view }: Props) {
  const [error, fail] = useState('')
  const [steps, show] = useState<GraphStep[]>([])
  const [busy, wait] = useState(false)
  const current = useRef<AbortController | null>(null)
  const report = work.graph
  const outdated = !!report && (report.issueUpdatedAt !== issue.updatedAt ||
    (!!work.ref && work.ref !== report.index.ref) || (!!context && !work.ref && context.ref !== report.index.ref))
  useEffect(() => {
    wait(false)
    return () => {
      current.current?.abort()
      current.current = null
    }
  }, [issue.repo, issue.number, issue.updatedAt, work.ref, report, stale])
  async function run(clue: string, startNode?: GraphNode) {
    if (busy || disabled || stale || current.current) return
    const ctrl = new AbortController()
    current.current = ctrl
    fail('')
    show([])
    wait(true)
    try {
      const { investigateGraph } = await import('./graphRun')
      ctrl.signal.throwIfAborted()
      const graph = await investigateGraph({
        issue, work, signal: ctrl.signal, clue, startNode, context, onProgress: show,
      })
      if (!ctrl.signal.aborted) save(graph)
    } catch (e) {
      if (!ctrl.signal.aborted) fail(e instanceof Error ? e.message : '图谱服务暂不可用，可继续浏览仓库文件。')
    } finally {
      if (current.current === ctrl) {
        current.current = null
        wait(false)
      }
    }
  }
  return <GraphPanel report={report} error={error} busy={busy} steps={steps} disabled={disabled || !!stale}
    outdated={outdated} start={run}
    stop={() => { current.current?.abort(); current.current = null; wait(false); show([]) }}
    download={() => report && saveFile('investigation-' + issue.number + '.md', graphMarkdown(issue, report))}
    view={(node) => report && view(node, report)} />
}
