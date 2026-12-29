export type GraphNode = {
  id: string
  name: string
  kind: string
  path: string
  line: number
  signature?: string
  snippet?: string
}
export type GraphIndex = {
  repo: string
  ref: string
  files: number
  nodes: number
  edges: number
  cached: boolean
  warnings: string[]
}
export type GraphStep = { label: string; detail: string; state: 'running' | 'done' | 'error' }
export type GraphReport = {
  index: GraphIndex
  branch: string
  createdAt: string
  issueUpdatedAt: string
  clue: string
  terms: string[]
  steps: GraphStep[]
  nodes: GraphNode[]
  edges: { from: string; to: string }[]
  focusId: string
  examined: string[]
  summary: string
  findings: string[]
  verification: string[]
  tests: string[]
  limitations: string[]
  guide?: { path: string; line: number; url: string; quote: string; caution: string }
  related?: { number: number; title: string; url: string; state: 'open' | 'closed' | 'merged' }[]
  analysis?: string
  analyst?: string
}
export type GraphProps = {
  report?: GraphReport
  steps: GraphStep[]
  busy: boolean
  error: string
  disabled: boolean
  outdated: boolean
  start: (clue: string, node?: GraphNode) => void
  stop: () => void
  view: (node: GraphNode) => void
  download: () => void
}
