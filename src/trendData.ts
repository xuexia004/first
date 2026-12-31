import { languages, validRepository } from './search.ts'

type Period = 1 | 7 | 30
type Activity = 'issues' | 'stars'
export type TrendOptions = {
  days: Period
  metric: Activity | 'total'
  multi: boolean
  language?: string
  range?: string
  page?: number
}
export type EventRow = { repo: string; count: number; actors: number; bins: number[] }
export type Project = { repo: string; stars: number; language: string; description: string; pushed: string; forks: number }
type Events = { metric: Activity; days: Period; items: EventRow[]; endAt: string; startAt: string; stale: boolean }
type Projects = { metric: 'total'; items: Project[]; more: boolean; partial: boolean }
type Board = Projects | Events

export const ranges: [string, string][] = [
  ['', '不限 Star'], ['0..99', '0 – 99 Star'], ['100..999', '100 – 999 Star'],
  ['1000..9999', '1,000 – 9,999 Star'], ['10000', '10k+ Star'], ['100000', '100k+ Star'],
]
// GitHub search exposes only the first 1,000 results. The existing repository
// endpoint requests 12 per page and accepts pages 1 through 83.
export const pageSize = 12
export const lastPage = 83
export function ranking(options: TrendOptions) {
  const { metric, days } = options
  const page = options.page && Number.isInteger(options.page) && options.page >= 1 && options.page <= lastPage ? options.page : 1
  const language = options.language && languages.includes(options.language) ? options.language : ''
  // A completely unbounded query often returns incomplete_results, even on
  // the first page. Use a visible initial threshold and let the user clear it.
  const range = ranges.find(([id]) => id === options.range)?.[0] ?? '10000'
  const params = new URLSearchParams({ sort: 'stars', page: String(page) })
  if (language) params.set('language', language)
  if (range.includes('..')) params.set('q', 'stars:' + range)
  else if (range) params.set('stars', range)
  const key = metric === 'total' ? 'repositories?' + params : 'trends?' + new URLSearchParams({ days: String(days), metric })
  return { key, page, language, range }
}

function count(n: number) {
  return Number.isSafeInteger(n) && n >= 0
}

export function readBoard(key: string, value: unknown): Board {
  // The same checks apply to responses and browser snapshots. Never trust a
  // saved external URL: build links from a verified owner/repo pair instead.
  const data = value as Board
  if (Array.isArray(data?.items) && data.items.every(row => typeof row?.repo === 'string' && validRepository(row.repo))) {
    if (key.startsWith('repositories?')) {
      const page = data as Projects
      if (page.items.length <= pageSize && page.items.every(item => count(item.stars) && count(item.forks)
        && typeof item.description === 'string' && typeof item.language === 'string' && typeof item.pushed === 'string'))
        return { metric: 'total', items: page.items, more: page.more === true, partial: page.partial === true }
    } else if (data.metric !== 'total' && key === ranking({ ...data, multi: true }).key &&
      Number.isFinite(Date.parse(data.endAt)) && data.items.every(row => count(row.count) && count(row.actors) &&
        Array.isArray(row.bins) && row.bins.length === (data.days === 1 ? 24 : data.days) && row.bins.every(count))) return data
  }
  throw Error('榜单数据有误。')
}

export type Snapshot = { board: Board; saved: number }
const cache = new Map<string, Snapshot>()
const storeKey = 'contriblens:public-rankings:v1'
const maxAge = 6 * 3600000

export function cachedBoard(key: string) {
  const entry = cache.get(key)
  return entry && Date.now() - entry.saved < maxAge ? entry : undefined
}

export function freshBoard(entry: Snapshot) {
  const duration = entry.board.metric === 'total' ? 120000 : entry.board.stale ? 60000 : 300000
  return Date.now() - entry.saved < duration
}

export function saveBoard(key: string, board: Board) {
  const entry = { board, saved: Date.now() }
  cache.delete(key)
  cache.set(key, entry)
  if (cache.size > 8) cache.delete(cache.keys().next().value!)
  try { sessionStorage.setItem(storeKey, JSON.stringify([...cache])) } catch { /* In-memory cache still works. */ }
  return entry
}

// Public repository data only. Keep a small, tab-scoped working set.
try {
  const entries = JSON.parse(sessionStorage.getItem(storeKey) ?? '[]')
  for (const [key, entry] of entries.slice(-8)) {
    if (count(entry.saved) && entry.saved <= Date.now() && Date.now() - entry.saved < maxAge)
      cache.set(key, { board: readBoard(key, entry.board), saved: entry.saved })
  }
} catch { /* Ignore unavailable or invalid storage. */ }
