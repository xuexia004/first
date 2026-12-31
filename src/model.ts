import type { Work } from './workflow'
import { useEffect, useState } from 'react'
import type { Issue } from './types'
import { category, prStatus, scoreParts, type MatchProfile } from './recommend'

export type Status = ReturnType<typeof category>
export type View = 'progress' | 'space' | 'trends' | 'discover' | 'saved' | 'drafts' | 'records'
export type Scan = {
  repo: string
  issues: Issue[]
  scannedAt: string
  query?: string
  total?: number
  incomplete?: boolean
  fromTrends?: boolean
}
export type Note = {
  activeDays?: string[]
  issue: Issue
  saved?: boolean
  via?: Work['via']
  verified?: number[]
  draft?: string
  work?: Work
}

export const statuses = {
  investigate: '值得调查',
  discuss: '需要讨论',
  active: '已有相关工作',
}
export const statusKeys = Object.keys(statuses) as Status[]
export const issueId = (i: Issue) => (i.demo ? 'demo:' : '') + i.repo.toLowerCase() + '#' + i.number
export const repoName = (i: Issue) => {
  if (!i.demo) return i.repo
  return i.repo.endsWith('/python-sdk') ? 'MCP Python SDK' : 'τ-Bench'
}
export const score = (i: Issue, skills: string[], profile?: MatchProfile) =>
  scoreParts(i, skills, profile).reduce((sum, part) => sum + part.points, 0)
export const defaultSkills = ['Python', 'TypeScript', '文档']

export function assignees(i: Issue) {
  return i.assignees.length ? i.assignees.map((a) => '@' + a).join('、') : '暂未指派'
}

export function pullRequests(i: Issue) {
  switch (prStatus(i)) {
    case 'linked': return `发现 ${i.prs?.length} 个关联 PR`
    case 'external': return `${i.prs?.length} 个跨仓库引用，待核实`
    case 'pending': return '待核实'
    case 'unknown': return '未能核实'
    case 'similar': return '有相似标题，待核实'
    case 'clear': return '暂未发现'
  }
}

// Condense GitHub templates only in the preview. The evidence pane keeps the full source.
export function excerpt(issue: Issue) {
  if (issue.summary) return issue.summary
  const text = issue.body
    .slice(0, 4000)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/^\s*#{1,6}\s+.*$/gm, '')
    .replace(/!?\[([^\]\n]*)\]\([^)\n]+\)/g, '$1')
    .replace(/(?:\x60+|\*\*|__)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return text || issue.body.trim().slice(0, 240) || '这条 Issue 没有附加描述。'
}

// The app remounts on each identity transition. Never reuse guest keys for an account.
let accountScope = ''
export function setLocalAccount(id?: string) {
  accountScope = id ? 'account:' + id + ':' : ''
}

export function localKey(key: string) {
  return (import.meta.env.MODE === 'showcase' ? 'contriblens:showcase:v1:' : 'contriblens:v1:') + accountScope + key
}

export function useLocal<T>(key: string, initial: T) {
  const name = localKey(key)
  const [value, set] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(name)
      if (raw) return JSON.parse(raw)
    } catch {
      /* Storage unavailable, continue in memory. */
    }
    return initial
  })
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    try {
      localStorage.setItem(name, JSON.stringify(value))
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [name, value])
  return [value, set, failed] as const
}

export const defaultFilters = { label: '', language: '', unassigned: false, withoutPR: false, minStars: '', maxStars: '' }
export type Filters = typeof defaultFilters

export function filterIssues(issues: Issue[], search: string, repo: string, filter: Filters) {
  const q = search.trim().toLowerCase()
  return issues.filter(
    (i) =>
      (!repo || repo === i.repo) &&
      (!filter.label || i.labels.includes(filter.label)) &&
      (!filter.language || i.language === filter.language) &&
      (!filter.unassigned || !i.assignees.length) &&
      (!filter.withoutPR || prStatus(i) === 'clear') &&
      (!q ||
        [i.title, i.repo, repoName(i), '#' + i.number, ...i.labels].join(' ').toLowerCase().includes(q)),
  )
}
