import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react'
import { api } from './workflow'
import { languages } from './search'
import { localKey } from './model'
import { cachedBatch, saveBatch, type Feed } from './feedCache'
import type { Issue, PullReference } from './types'

export type Source = 'home' | 'demo' | 'scan'

export function useDiscovery(enabled: boolean, skills: string[], reading = false) {
  const language = skills.map((s) => languages.find((l) => l.toLowerCase() === s.toLowerCase())).find(Boolean) ?? ''
  const key = localKey('public-feed')
  const [round, request] = useState(0)
  const manual = useRef(false)
  const [snapshot, setSnapshot] = useState<{ language: string; feed: Feed; cached?: boolean }>()
  const [pending, setPending] = useState<Feed>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const current = snapshot?.language === language ? snapshot : undefined
  const receive = useEffectEvent((feed: Feed, cached: boolean, explicit: boolean) => {
    if (cached && current) return
    // A partial cold start must not replace a complete batch or switch the
    // focused Issue underneath an active conversation.
    if (current && feed.refreshing) return
    if (current && !explicit && reading && JSON.stringify(feed.issues) !== JSON.stringify(current.feed.issues)) {
      setPending(feed)
      return
    }
    setPending(undefined)
    setSnapshot({ language, feed, cached })
  })

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    const { signal } = controller
    const explicit = manual.current
    manual.current = false
    let timer = 0
    let busy = false
    let next = 0
    let received = false
    setPending(undefined)
    setError('')
    const schedule = (ms: number, attempt = 0) => {
      next = Date.now() + ms
      window.clearTimeout(timer)
      timer = window.setTimeout(() => { if (!document.hidden) void load(attempt) }, ms)
    }
    async function load(attempt = 0, forced = false) {
      if (signal.aborted || busy) return
      busy = true
      setLoading(true)
      const params = new URLSearchParams()
      if (language) params.set('language', language)
      if (forced) params.set('refresh', '1')
      try {
        const data = await api<Feed>('discover' + (params.size ? '?' + params : ''), undefined,
          AbortSignal.any([signal, AbortSignal.timeout(22000)]))
        if (signal.aborted) return
        if (!data.issues?.length) throw Error('本轮未找到可推荐的公开任务。')
        received = true
        setError('')
        const delays = [2000, 3000, 4000]
        const waiting = data.refreshing && attempt < delays.length
        receive({ ...data, refreshing: !!waiting }, false, forced)
        saveBatch(key, language, data)
        if (waiting) {
          schedule(delays[attempt], attempt + 1)
          return
        }
      } catch (e: any) {
        if (signal.aborted) return
        setError(e.name === 'TimeoutError' ? 'GitHub 请求超时。' : e.message)
      } finally {
        busy = false
        if (!signal.aborted) setLoading(false)
      }
      schedule(300000)
    }
    function resume() {
      if (!document.hidden && Date.now() >= next) void load()
    }
    // Start both reads in parallel. A slow or blocked storage operation
    // cannot delay the first response or roll back newer network data.
    void cachedBatch(key, language).then(batch => {
      if (batch && !signal.aborted && !received) receive(batch.feed, true, false)
    })
    void load(0, explicit)
    document.addEventListener('visibilitychange', resume)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [language, enabled, key, round])
  return {
    feed: current?.feed, language, cached: current?.cached, loading, error,
    // Sample new activity even when the reader keeps the previous Issue list.
    heatFeed: current && (pending ?? current.feed),
    pending: !!pending,
    accept: () => {
      if (pending) setSnapshot({ language, feed: pending })
      setPending(undefined)
    },
    refresh: () => { manual.current = true; request(n => n + 1) },
  }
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
  pull?: PullReference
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
// Use metadata that was already fetched for the detail panel. Never fan out
// one GitHub request per search row just to compute the initial ranking.
const listeners = new Set<() => void>()
let revision = 0
function subscribe(notify: () => void) {
  listeners.add(notify)
  return () => { listeners.delete(notify) }
}
const snapshot = () => revision

export function useResolvedLanguages(issues: Issue[]) {
  useSyncExternalStore(subscribe, snapshot)
  return issues.map((issue) => {
    if (issue.demo || issue.language) return issue
    const cached = repositories.get(issue.repo.toLowerCase())
    const language = cached && cached.expires > Date.now() && cached.value.language
    return language ? { ...issue, language } : issue
  })
}

export function useRepository(issue: Issue) {
  const [meta, set] = useState<Repository>()
  const [failed, fail] = useState(false)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    set(undefined)
    fail(false)
    if (issue.demo) return
    const cached = repositories.get(issue.repo.toLowerCase())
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
          repositories.set(issue.repo.toLowerCase(), { expires: Date.now() + 600000, value })
          if (repositories.size > 128) repositories.delete(repositories.keys().next().value!)
          revision++
          listeners.forEach((notify) => notify())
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
  const matching = !issue.demo && meta?.repo.toLowerCase() === issue.repo.toLowerCase()
  return { meta: matching ? meta : undefined, failed, retry: () => retry((n) => n + 1) }
}
