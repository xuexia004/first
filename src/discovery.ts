import { useEffect, useState } from 'react'
import { api } from './workflow'
import { languages } from './search'
import type { Issue } from './types'

export type Source = 'home' | 'demo' | 'scan'
type Feed = { issues: Issue[]; fetchedAt: string; partial: boolean }

export function useDiscovery(enabled: boolean, skills: string[]) {
  const language = skills.map((s) => languages.find((l) => l.toLowerCase() === s.toLowerCase())).find(Boolean)
  const [round, request] = useState(0)
  const [feed, setFeed] = useState<Feed>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    setLoading(true)
    setError('')
    api<Feed>(
      'discover' + (language ? '?language=' + encodeURIComponent(language) : ''),
      undefined,
      AbortSignal.any([controller.signal, AbortSignal.timeout(22000)]),
    )
      .then((data) => {
        if (controller.signal.aborted) return
        if (!data.issues?.length) throw Error('本轮未找到可推荐的公开任务。')
        setFeed(data)
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.name === 'TimeoutError' ? 'GitHub 请求超时。' : e.message)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [language, enabled, round])
  return { feed, loading, error, refresh: () => request((n) => n + 1) }
}

// A seed is fixed for the entire visit. Typing, paging and unrelated renders
// never reshuffle the list. A new batch defers the last visible set of tasks.
export function batchOrder<T extends Issue>(
  issues: T[],
  rank: (issue: T) => number,
  batch: { seed: number; skip: string[] },
  identify: (issue: T) => string,
) {
  let seed = batch.seed
  const weighted = issues
    .map((issue) => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      return {
        issue,
        weight: rank(issue) + (seed / 2 ** 32) * 23 - (batch.skip.includes(identify(issue)) ? 130 : 0),
      }
    })
    .sort((a, b) => b.weight - a.weight)
  const seen = new Set<string>()
  const distinct: T[] = [],
    rest: T[] = []
  for (const { issue } of weighted) {
    if (seen.has(issue.repo) || batch.skip.includes(identify(issue))) rest.push(issue)
    else distinct.push(issue)
    seen.add(issue.repo)
  }
  return distinct.concat(rest)
}

export const freshBatch = (skip: string[] = []) => ({ seed: Math.floor(Math.random() * 2 ** 32), skip })
export const dateText = (value?: string) => {
  if (!value || !Number.isFinite(Date.parse(value))) return '时间未知'
  return new Date(value).toLocaleDateString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' })
}
export const timeText = (value?: string) => {
  if (!value || !Number.isFinite(Date.parse(value))) return '时间未知'
  return new Date(value).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export type Repository = {
  repo: string
  description: string
  language: string
  stars: number
  forks: number
  openIssues: number
  updatedAt: string
  license: string
  topics: string[]
  url: string
  archived: boolean
  defaultBranch: string
}
export type EventRow = {
  kind: string
  author: string
  association?: 'OWNER' | 'MEMBER' | 'COLLABORATOR' | 'CONTRIBUTOR'
  createdAt: string
  body: string
  url: string
}
export type Thread = {
  repo: string
  number: number
  state: 'open' | 'closed'
  stateReason: string
  title: string
  body: string
  author: string
  createdAt: string
  updatedAt: string
  fetchedAt: string
  comments: number
  assignees: string[]
  labels: string[]
  url: string
  events: EventRow[]
  partial: boolean
  page: number
  hasNext: boolean
}
const repositories = new Map<string, { expires: number; value: Repository }>()
export function useRepository(issue: Issue) {
  const [meta, set] = useState<Repository>()
  const [failed, fail] = useState(false)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (issue.demo) return
    const cached = repositories.get(issue.repo)
    if (cached && cached.expires > Date.now()) {
      set(cached.value)
      return
    }
    const ctrl = new AbortController()
    fail(false)
    const timer = window.setTimeout(() => {
      api<Repository>(
        'repository?repo=' + encodeURIComponent(issue.repo),
        undefined,
        AbortSignal.any([ctrl.signal, AbortSignal.timeout(12000)]),
      )
        .then((value) => {
          if (value.repo.toLowerCase() !== issue.repo.toLowerCase()) throw Error()
          if (ctrl.signal.aborted) return
          repositories.set(issue.repo, { expires: Date.now() + 600000, value })
          set(value)
        })
        .catch(() => {
          if (!ctrl.signal.aborted) fail(true)
        })
    }, 300)
    return () => {
      ctrl.abort()
      window.clearTimeout(timer)
    }
  }, [issue.demo, issue.repo, attempt])
  return { meta, failed, retry: () => retry((n) => n + 1) }
}
