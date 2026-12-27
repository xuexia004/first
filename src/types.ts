export type PullReference = {
  number: number
  title: string
  url: string
  state: string
  reference?: string
}
type Coverage = 'complete' | 'limited' | 'unavailable'

export interface Issue {
  repo: string
  number: number
  title: string
  body: string
  labels: string[]
  updatedAt: string
  comments: number
  assignees: string[]
  prs: PullReference[] | null
  possiblePrs?: PullReference[]
  prCheck?: { timeline: Coverage; open: Coverage }
  discussion: { author: string; body: string; url: string }[] | null
  url: string
  language: string
  summary?: string
  suggestion?: string
  demo?: boolean
  pending?: boolean
}
